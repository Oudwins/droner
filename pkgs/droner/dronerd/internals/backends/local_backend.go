package backends

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/db"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
	"github.com/Oudwins/droner/pkgs/droner/internals/timeouts"
	opencode "github.com/sst/opencode-sdk-go"
)

type commandFunc func(name string, args ...string) *exec.Cmd

var execCommand commandFunc = exec.Command

var opencodeAutorunTimeout = timeouts.MinutesDefault

func shellQuote(raw string) string {
	return "'" + strings.ReplaceAll(raw, "'", `'"'"'`) + "'"
}

func tmuxOpencodeAttachCommand(opencodeURL string, opencodeSessionID string, worktreePath string) string {
	var command strings.Builder
	command.WriteString("opencode attach ")
	command.WriteString(shellQuote(opencodeURL))
	if strings.TrimSpace(opencodeSessionID) != "" {
		command.WriteString(" --session ")
		command.WriteString(shellQuote(opencodeSessionID))
	}
	command.WriteString(" --dir ")
	command.WriteString(shellQuote(worktreePath))
	command.WriteString(`; exec "${SHELL:-/bin/sh}"`)
	return command.String()
}

func (l LocalBackend) HydrateSession(ctx context.Context, session sessions.State, agentConfig AgentConfig) (HydrationResult, error) {
	sessionName, err := requireTmuxSessionName(session)
	if err != nil {
		return HydrationResult{Status: db.SessionStatusFailed, Error: err.Error()}, nil
	}

	exists, err := l.tmuxSessionExists(sessionName)
	if err != nil {
		return HydrationResult{Status: db.SessionStatusFailed, Error: fmt.Sprintf("failed to inspect tmux session: %v", err)}, nil
	}
	if exists {
		return HydrationResult{Status: db.SessionStatusActiveIdle}, nil
	}

	info, err := os.Stat(session.WorktreePath)
	if err != nil {
		if os.IsNotExist(err) {
			return HydrationResult{Status: db.SessionStatusDeleted}, nil
		}
		return HydrationResult{Status: db.SessionStatusFailed, Error: fmt.Sprintf("failed to stat worktree path: %v", err)}, nil
	}
	if !info.IsDir() {
		return HydrationResult{Status: db.SessionStatusFailed, Error: "worktree path is not a directory"}, nil
	}

	if err := l.hydrateLocalRuntime(ctx, session, agentConfig); err != nil {
		return HydrationResult{Status: db.SessionStatusFailed, Error: err.Error()}, nil
	}

	return HydrationResult{Status: db.SessionStatusActiveIdle}, nil
}

func (l LocalBackend) CreateSession(ctx context.Context, session sessions.State, agentConfig AgentConfig, opts ...CreateSessionOptions) (retErr error) {
	sessionName, err := requireTmuxSessionName(session)
	if err != nil {
		return err
	}
	if agentConfig.Harness == conf.HarnessPi {
		if _, _, err := resolvePiRuntime(); err != nil {
			return err
		}
	}
	createOpts := CreateSessionOptions{}
	if len(opts) > 0 {
		createOpts = opts[0]
	}
	branchState, branchStateErr := l.resolveBranchState(session.RepoPath, session.Branch)
	if branchStateErr != nil {
		return branchStateErr
	}
	targetWorktreeExisted, worktreeExistsErr := worktreeDirExists(session.WorktreePath)
	if worktreeExistsErr != nil {
		return worktreeExistsErr
	}

	defer func() {
		if retErr == nil {
			return
		}

		// Best-effort cleanup. We prefer to leave no partial state behind.
		_ = l.killTmuxSession(sessionName)

		cleanRoot := filepath.Clean(l.config.WorktreeDir)
		cleanWorktree := filepath.Clean(session.WorktreePath)
		if !targetWorktreeExisted && cleanRoot != "" && cleanWorktree != "" {
			if rel, err := filepath.Rel(cleanRoot, cleanWorktree); err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
				_ = l.removeGitWorktreeFromRepo(session.RepoPath, cleanWorktree)
				_ = os.RemoveAll(cleanWorktree)
			}
		}

		if !targetWorktreeExisted && !branchState.localExists {
			if commonGitDir, err := l.gitCommonDirFromRepo(session.RepoPath); err == nil {
				_ = l.deleteGitBranch(commonGitDir, session.Branch)
			}
		}
	}()

	if err := os.MkdirAll(l.config.WorktreeDir, 0o755); err != nil {
		return fmt.Errorf("failed to create worktree root: %w", err)
	}
	reused, cleanupCandidate, prepareErr := l.prepareSessionWorktree(ctx, session, createOpts, branchState, targetWorktreeExisted)
	if prepareErr != nil {
		return prepareErr
	}
	if cleanupCandidate != nil && createOpts.MarkReusableWorktreeDeletion != nil {
		createOpts.MarkReusableWorktreeDeletion(*cleanupCandidate)
	}
	if !reused {
		if err := l.createGitWorktree(session.RepoPath, session.WorktreePath, session.Branch, branchState); err != nil {
			return err
		}
	}
	if err := l.runCursorWorktreeSetup(session.RepoPath, session.WorktreePath, session.Branch); err != nil {
		return err
	}
	switch agentConfig.Harness {
	case "", conf.HarnessOpenCode:
		if err := l.createOpencodeRuntime(ctx, session, agentConfig); err != nil {
			return err
		}
	case conf.HarnessPi:
		if err := l.createTmuxPiSession(session, agentConfig, true); err != nil {
			return err
		}
	default:
		return fmt.Errorf("unsupported harness %q", agentConfig.Harness)
	}
	if err := l.createTmuxTerminalWindow(sessionName, session.WorktreePath); err != nil {
		return err
	}
	if err := l.createTmuxTerminalSplitWindow(sessionName, session.WorktreePath); err != nil {
		return err
	}
	if err := l.selectTmuxWindow(sessionName, "^"); err != nil {
		return err
	}
	return nil
}

type localBranchState struct {
	localExists bool
	remoteRef   string
}

func (l LocalBackend) prepareSessionWorktree(ctx context.Context, session sessions.State, createOpts CreateSessionOptions, branchState localBranchState, targetWorktreeExisted bool) (bool, *sessions.State, error) {
	if targetWorktreeExisted {
		if createOpts.LookupWorktreeSession != nil {
			ref, err := createOpts.LookupWorktreeSession(ctx, session.WorktreePath)
			if err != nil {
				return false, nil, err
			}
			if ref != nil && ref.StreamID != "" && ref.StreamID != createOpts.CurrentStreamID && isBlockedWorktreeState(ref.PublicState.String()) {
				return false, nil, fmt.Errorf("session already exists for worktree (status=%s streamID=%s)", ref.PublicState, ref.StreamID)
			}
		}
		if err := l.reuseExistingWorktreeInPlace(session, branchState); err != nil {
			return false, nil, err
		}
		return true, nil, nil
	}

	if createOpts.NextReusableWorktree != nil {
		for {
			candidate, err := createOpts.NextReusableWorktree(ctx)
			if err != nil {
				return false, nil, err
			}
			if candidate == nil {
				break
			}
			reuseCandidate, ok, err := l.tryReuseProvidedWorktree(session, *candidate, branchState)
			if err != nil {
				return false, nil, err
			}
			if ok {
				return true, &reuseCandidate, nil
			}
		}
	}

	return false, nil, nil
}

func (l LocalBackend) tryReuseProvidedWorktree(session sessions.State, candidate sessions.State, branchState localBranchState) (sessions.State, bool, error) {
	cleanRepoPath := filepath.Clean(session.RepoPath)
	cleanTarget := filepath.Clean(session.WorktreePath)
	cleanRoot := filepath.Clean(l.config.WorktreeDir)
	oldWorktreePath := filepath.Clean(candidate.WorktreePath)

	if filepath.Clean(candidate.RepoPath) != cleanRepoPath {
		return candidate, false, nil
	}
	if oldWorktreePath == "" || oldWorktreePath == cleanTarget {
		return candidate, false, nil
	}
	rel, relErr := filepath.Rel(cleanRoot, oldWorktreePath)
	if relErr != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return candidate, false, nil
	}
	info, statErr := os.Stat(oldWorktreePath)
	if statErr != nil || !info.IsDir() {
		return candidate, false, nil
	}

	_ = l.killTmuxSession(candidate.TmuxSessionName)
	if err := l.resetAndCleanWorktree(oldWorktreePath); err != nil {
		return candidate, false, nil
	}
	if err := l.moveGitWorktree(cleanRepoPath, oldWorktreePath, cleanTarget); err != nil {
		return candidate, false, nil
	}
	if err := l.prepareWorktreeForBranch(cleanRepoPath, cleanTarget, session.Branch, branchState); err != nil {
		return candidate, false, err
	}

	commonGitDir, err := l.gitCommonDirFromWorktree(cleanTarget)
	if err != nil {
		return candidate, false, err
	}
	if err := l.deleteGitBranch(commonGitDir, candidate.Branch); err != nil {
		return candidate, false, err
	}
	return candidate, true, nil
}

func (l LocalBackend) gitCommonDirFromRepo(repoPath string) (string, error) {
	cmd := execCommand("git", "-C", repoPath, "rev-parse", "--git-common-dir")
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to determine git common dir: %s", strings.TrimSpace(string(output)))
	}
	commonDir := strings.TrimSpace(string(output))
	if commonDir == "" {
		return "", errors.New("failed to determine git common dir")
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repoPath, commonDir)
	}
	return commonDir, nil
}

func (l LocalBackend) removeGitWorktreeFromRepo(repoPath string, worktreePath string) error {
	cmd := execCommand("git", "-C", repoPath, "worktree", "remove", "--force", worktreePath)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to remove worktree: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) DeleteSession(_ context.Context, session sessions.State) error {
	sessionName, err := requireTmuxSessionName(session)
	if err != nil {
		return err
	}
	if err := l.killTmuxSession(sessionName); err != nil {
		return err
	}
	worktreePath := session.WorktreePath
	if strings.TrimSpace(worktreePath) == "" {
		return nil
	}
	if _, err := os.Stat(worktreePath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	commonGitDir, err := l.gitCommonDirFromWorktree(worktreePath)
	if err != nil {
		return err
	}
	if err := l.removeGitWorktree(worktreePath); err != nil {
		return err
	}
	if err := l.deleteGitBranch(commonGitDir, session.Branch); err != nil {
		return err
	}
	return nil
}

func (l LocalBackend) CompleteSession(_ context.Context, session sessions.State) error {
	sessionName, err := requireTmuxSessionName(session)
	if err != nil {
		return err
	}
	return l.killTmuxSession(sessionName)
}

func requireTmuxSessionName(session sessions.State) (string, error) {
	sessionName := strings.TrimSpace(session.TmuxSessionName)
	if sessionName == "" {
		return "", errors.New("tmux session name is required")
	}
	return sessionName, nil
}

func (l LocalBackend) createGitWorktree(repoPath string, worktreePath string, branchName string, branchState localBranchState) error {
	if strings.TrimSpace(branchName) == "" {
		return errors.New("branch name is required")
	}

	if branchState.localExists {
		cmd := execCommand("git", "-C", repoPath, "worktree", "add", "--force", worktreePath, branchName)
		if output, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("failed to create worktree: %s: %s", err.Error(), strings.TrimSpace(string(output)))
		}
		if err := os.MkdirAll(worktreePath, 0o755); err != nil {
			return fmt.Errorf("failed to create worktree directory: %w", err)
		}
		return nil
	}

	baseRef := branchState.remoteRef
	if baseRef == "" {
		var err error
		baseRef, err = l.resolveBaseRef(repoPath)
		if err != nil {
			return err
		}
	}

	cmd := execCommand("git", "-C", repoPath, "worktree", "add", "-b", branchName, worktreePath, baseRef)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to create worktree: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	if err := os.MkdirAll(worktreePath, 0o755); err != nil {
		return fmt.Errorf("failed to create worktree directory: %w", err)
	}
	return nil
}

func (l LocalBackend) reuseExistingWorktreeInPlace(session sessions.State, branchState localBranchState) error {
	_ = l.killTmuxSession(session.TmuxSessionName)
	if err := l.resetAndCleanWorktree(session.WorktreePath); err != nil {
		return err
	}
	return l.prepareWorktreeForBranch(session.RepoPath, session.WorktreePath, session.Branch, branchState)
}

func (l LocalBackend) prepareWorktreeForBranch(repoPath string, worktreePath string, branchName string, branchState localBranchState) error {
	if branchState.localExists {
		return l.checkoutExistingBranch(worktreePath, branchName)
	}
	baseRef := branchState.remoteRef
	if baseRef == "" {
		var err error
		baseRef, err = l.resolveBaseRef(repoPath)
		if err != nil {
			return err
		}
	}
	return l.checkoutNewBranch(worktreePath, branchName, baseRef)
}

func (l LocalBackend) resolveBranchState(repoPath string, branchName string) (localBranchState, error) {
	state := localBranchState{}
	localExists, err := l.gitRefExists(repoPath, "refs/heads/"+branchName)
	if err != nil {
		return state, err
	}
	state.localExists = localExists
	if localExists {
		return state, nil
	}
	remoteExists, err := l.gitRefExists(repoPath, "refs/remotes/origin/"+branchName)
	if err != nil {
		return state, err
	}
	if remoteExists {
		state.remoteRef = "refs/remotes/origin/" + branchName
	}
	return state, nil
}

func worktreeDirExists(worktreePath string) (bool, error) {
	info, err := os.Stat(worktreePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !info.IsDir() {
		return false, fmt.Errorf("worktree path is not a directory")
	}
	return true, nil
}

func isBlockedWorktreeState(state string) bool {
	switch strings.TrimSpace(state) {
	case "queued", "active.idle", "active.busy", "completing", "deleting":
		return true
	default:
		return false
	}
}

func (l LocalBackend) gitRefExists(repoPath string, ref string) (bool, error) {
	check := execCommand("git", "-C", repoPath, "show-ref", "--verify", "--quiet", ref)
	if err := check.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return false, nil
		}
		return false, fmt.Errorf("failed to check git ref %q: %w", ref, err)
	}
	return true, nil
}

func (l LocalBackend) removeGitWorktree(worktreePath string) error {
	cmd := execCommand("git", "-C", worktreePath, "worktree", "remove", "--force", worktreePath)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to remove worktree: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) gitCommonDirFromWorktree(worktreePath string) (string, error) {
	cmd := execCommand("git", "-C", worktreePath, "rev-parse", "--git-common-dir")
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to determine git common dir: %s", strings.TrimSpace(string(output)))
	}
	commonDir := strings.TrimSpace(string(output))
	if commonDir == "" {
		return "", errors.New("failed to determine git common dir")
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(worktreePath, commonDir)
	}
	return commonDir, nil
}

func (l LocalBackend) deleteGitBranch(commonGitDir string, sessionID string) error {
	if sessionID == "" {
		return nil
	}
	check := execCommand("git", "--git-dir", commonGitDir, "show-ref", "--verify", "--quiet", "refs/heads/"+sessionID)
	if err := check.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return nil
		}
		return fmt.Errorf("failed to check branch: %w", err)
	}
	cmd := execCommand("git", "--git-dir", commonGitDir, "branch", "-D", sessionID)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to delete branch: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) createTmuxOpencodeSession(sessionName string, worktreePath string, agentConfig AgentConfig, opencodeSessionID string) error {
	opencodeURL := fmt.Sprintf("http://%s:%d", agentConfig.Opencode.Hostname, agentConfig.Opencode.Port)
	opencodeArgs := []string{"new-session", "-d", "-s", sessionName, "-n", "opencode", "-c", worktreePath, "sh", "-lc", tmuxOpencodeAttachCommand(opencodeURL, opencodeSessionID, worktreePath)}
	newSession := execCommand("tmux", opencodeArgs...)
	if output, err := newSession.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to create tmux opencode session: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) createOpencodeRuntime(ctx context.Context, session sessions.State, agentConfig AgentConfig) error {
	opencodeConfig := agentConfig.Opencode
	if err := l.ensureOpencodeServer(ctx, session.WorktreePath, opencodeConfig); err != nil {
		return err
	}
	opencodeSessionID := ""
	if opencodeInputHasContent(agentConfig) {
		var err error
		opencodeSessionID, err = l.createOpencodeSession(ctx, opencodeConfig, session.WorktreePath)
		if err != nil {
			return fmt.Errorf("Create agent session from worktree %q: %w", session.WorktreePath, err)
		}
	}
	agentConfig.Opencode = opencodeConfig
	if err := l.createTmuxOpencodeSession(session.TmuxSessionName, session.WorktreePath, agentConfig, opencodeSessionID); err != nil {
		return err
	}
	if !opencodeInputHasContent(agentConfig) {
		return nil
	}
	cfg := opencodeConfig
	opencodeSession := opencodeSessionID
	dir := session.WorktreePath
	model := agentConfig.Model
	agentName := agentConfig.AgentName
	message := agentConfig.Message
	command := messages.CloneCommand(agentConfig.Command)
	go func() {
		promptCtx, cancel := context.WithTimeout(context.Background(), opencodeAutorunTimeout)
		defer cancel()
		if err := l.sendOpencodeInitialInput(promptCtx, cfg, opencodeSession, dir, model, agentName, message, command); err != nil {
			slog.Warn(
				"failed to autorun opencode prompt",
				slog.String("sessionID", session.Branch),
				slog.String("opencodeSessionID", opencodeSession),
				slog.String("error", err.Error()),
			)
		}
	}()
	return nil
}

func opencodeMessageHasContent(message *messages.Message) bool {
	if message == nil || len(message.Parts) == 0 {
		return false
	}
	for _, part := range message.Parts {
		switch part.Type {
		case messages.PartTypeText:
			if strings.TrimSpace(part.Text) != "" {
				return true
			}
		default:
			return true
		}
	}
	return false
}

func opencodeInputHasContent(agentConfig AgentConfig) bool {
	if opencodeMessageHasContent(agentConfig.Message) {
		return true
	}
	return agentConfig.Command != nil && agentConfig.Command.HasContent()
}

func (l LocalBackend) createTmuxTerminalWindow(sessionName string, worktreePath string) error {
	newTerminal := execCommand("tmux", "new-window", "-t", sessionName, "-n", "terminal", "-c", worktreePath)
	if output, err := newTerminal.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to create tmux terminal window: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) createTmuxTerminalSplitWindow(sessionName string, worktreePath string) error {
	const windowName = "terminal-split"

	newTerminal := execCommand("tmux", "new-window", "-t", sessionName, "-n", windowName, "-c", worktreePath)
	if output, err := newTerminal.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to create tmux split terminal window: %s", strings.TrimSpace(string(output)))
	}

	splitTerminal := execCommand("tmux", "split-window", "-h", "-t", sessionName+":"+windowName, "-c", worktreePath)
	if output, err := splitTerminal.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to split tmux terminal window: %s", strings.TrimSpace(string(output)))
	}

	return nil
}

func (l LocalBackend) selectTmuxWindow(sessionName string, target string) error {
	selectWindow := execCommand("tmux", "select-window", "-t", sessionName+":"+target)
	if output, err := selectWindow.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to select tmux window %q: %s", target, strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) hydrateLocalRuntime(ctx context.Context, session sessions.State, agentConfig AgentConfig) (retErr error) {
	defer func() {
		if retErr == nil {
			return
		}
		_ = l.killTmuxSession(session.TmuxSessionName)
	}()
	switch agentConfig.Harness {
	case "", conf.HarnessOpenCode:
		return l.hydrateOpencodeRuntime(ctx, session.TmuxSessionName, session.WorktreePath, agentConfig)
	case conf.HarnessPi:
		if err := l.createTmuxPiSession(session, agentConfig, false); err != nil {
			return err
		}
		if err := l.createTmuxTerminalWindow(session.TmuxSessionName, session.WorktreePath); err != nil {
			return err
		}
		if err := l.createTmuxTerminalSplitWindow(session.TmuxSessionName, session.WorktreePath); err != nil {
			return err
		}
		return l.selectTmuxWindow(session.TmuxSessionName, "^")
	default:
		return fmt.Errorf("unsupported harness %q", agentConfig.Harness)
	}
}

func (l LocalBackend) hydrateOpencodeRuntime(ctx context.Context, sessionName string, worktreePath string, agentConfig AgentConfig) error {

	opencodeConfig := agentConfig.Opencode
	if err := l.ensureOpencodeServer(ctx, worktreePath, opencodeConfig); err != nil {
		return err
	}

	opencodeSessionID, err := l.latestOpencodeSessionID(ctx, opencodeConfig, worktreePath)
	if err != nil {
		return err
	}
	shouldAutorun := false
	if opencodeSessionID == "" && opencodeInputHasContent(agentConfig) {
		opencodeSessionID, err = l.createOpencodeSession(ctx, opencodeConfig, worktreePath)
		if err != nil {
			return err
		}
		shouldAutorun = true
	}

	agentConfig.Opencode = opencodeConfig
	if err := l.createTmuxOpencodeSession(sessionName, worktreePath, agentConfig, opencodeSessionID); err != nil {
		return err
	}

	if shouldAutorun {
		cfg := opencodeConfig
		session := opencodeSessionID
		dir := worktreePath
		model := agentConfig.Model
		agentName := agentConfig.AgentName
		message := agentConfig.Message
		command := messages.CloneCommand(agentConfig.Command)
		go func() {
			promptCtx, cancel := context.WithTimeout(context.Background(), opencodeAutorunTimeout)
			defer cancel()
			if err := l.sendOpencodeInitialInput(promptCtx, cfg, session, dir, model, agentName, message, command); err != nil {
				slog.Warn(
					"failed to autorun opencode prompt during hydration",
					slog.String("sessionName", sessionName),
					slog.String("opencodeSessionID", session),
					slog.String("error", err.Error()),
				)
			}
		}()
	}

	if err := l.createTmuxTerminalWindow(sessionName, worktreePath); err != nil {
		return err
	}

	if err := l.createTmuxTerminalSplitWindow(sessionName, worktreePath); err != nil {
		return err
	}

	if err := l.selectTmuxWindow(sessionName, "^"); err != nil {
		return err
	}

	return nil
}

func (l LocalBackend) tmuxSessionExists(sessionName string) (bool, error) {
	check := execCommand("tmux", "has-session", "-t", sessionName)
	if err := check.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (l LocalBackend) killTmuxSession(sessionName string) error {
	check := execCommand("tmux", "has-session", "-t", sessionName)
	if err := check.Run(); err != nil {
		return nil
	}
	cmd := execCommand("tmux", "kill-session", "-t", sessionName)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to kill tmux session: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) ensureOpencodeServer(ctx context.Context, worktreePath string, config conf.OpenCodeConfig) error {
	if l.opencodeHealthy(ctx, config) {
		return nil
	}

	cmd := execCommand(
		"opencode",
		"serve",
		"--hostname",
		config.Hostname,
		"--port",
		fmt.Sprintf("%d", config.Port),
	)

	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		cmd.Dir = home
	} else {
		cmd.Dir = worktreePath
	}

	cmd.Stdin = nil
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	cmd.Env = os.Environ()

	// Detach from any controlling terminal/session (e.g. tmux) so the server
	// keeps running even if the tmux session is killed.
	detachCmd(cmd)

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start opencode server: %w", err)
	}
	_ = cmd.Process.Release()

	return l.waitForOpencode(ctx, config, timeouts.SecondLong)
}

func (l LocalBackend) opencodeHealthy(ctx context.Context, config conf.OpenCodeConfig) bool {
	client := &http.Client{Timeout: timeouts.SecondShort}
	url := fmt.Sprintf("http://%s:%d/global/health", config.Hostname, config.Port)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (l LocalBackend) waitForOpencode(ctx context.Context, config conf.OpenCodeConfig, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			return err
		}
		if l.opencodeHealthy(ctx, config) {
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for opencode server at %s:%d", config.Hostname, config.Port)
}

func opencodePartsFromMessage(message *messages.Message, worktreePath string) ([]opencode.SessionPromptParamsPartUnion, error) {
	if message == nil || len(message.Parts) == 0 {
		return nil, nil
	}
	parts := make([]opencode.SessionPromptParamsPartUnion, 0, len(message.Parts))
	for _, p := range message.Parts {
		switch p.Type {
		case messages.PartTypeText:
			if strings.TrimSpace(p.Text) == "" {
				continue
			}
			parts = append(parts, opencode.TextPartInputParam{
				Type: opencode.F(opencode.TextPartInputTypeText),
				Text: opencode.F(p.Text),
			})
		case messages.PartTypeFile:
			filePart, err := opencodeFilePartFromMessagePart(p, worktreePath)
			if err != nil {
				return nil, err
			}
			parts = append(parts, filePart)
		}
	}
	return parts, nil
}

func opencodeFilePartFromMessagePart(part messages.MessagePart, worktreePath string) (opencode.FilePartInputParam, error) {
	if part.File == nil {
		return opencode.FilePartInputParam{}, errors.New("file message part is missing file payload")
	}
	filename := strings.TrimSpace(part.File.Filename)
	mimeType := strings.TrimSpace(part.File.Mime)
	inlineURL := ""
	if part.File.URL != nil {
		inlineURL = strings.TrimSpace(*part.File.URL)
	}
	if inlineURL != "" {
		if mimeType == "" {
			return opencode.FilePartInputParam{}, errors.New("inline file message part is missing mime type")
		}
		if filename == "" {
			return opencode.FilePartInputParam{}, errors.New("inline file message part is missing filename")
		}
		return opencode.FilePartInputParam{
			Type:     opencode.F(opencode.FilePartInputTypeFile),
			URL:      opencode.F(inlineURL),
			Mime:     opencode.F(mimeType),
			Filename: opencode.F(filename),
		}, nil
	}
	if part.File.Source == nil {
		return opencode.FilePartInputParam{}, errors.New("file message part is missing file source")
	}
	if strings.TrimSpace(worktreePath) == "" {
		return opencode.FilePartInputParam{}, errors.New("worktree path is required for file message parts")
	}
	relativePath := part.File.Source.Path
	absolutePath := filepath.Join(worktreePath, relativePath)
	info, err := os.Stat(absolutePath)
	if err != nil {
		return opencode.FilePartInputParam{}, fmt.Errorf("resolve file part %q: %w", relativePath, err)
	}
	if info.IsDir() {
		return opencode.FilePartInputParam{}, fmt.Errorf("resolve file part %q: path is a directory", relativePath)
	}
	fileURL, err := localFileURL(absolutePath)
	if err != nil {
		return opencode.FilePartInputParam{}, fmt.Errorf("resolve file part %q url: %w", relativePath, err)
	}
	if filename == "" {
		filename = filepath.Base(relativePath)
	}
	mimeType = "text/plain"
	source := opencode.FilePartSourceUnionParam(opencode.FileSourceParam{
		Type: opencode.F(opencode.FileSourceTypeFile),
		Path: opencode.F(relativePath),
		Text: opencode.F(opencode.FilePartSourceTextParam{}),
	})
	if part.File.Source != nil && part.File.Source.Text != nil {
		source = opencode.FileSourceParam{
			Type: opencode.F(opencode.FileSourceTypeFile),
			Path: opencode.F(relativePath),
			Text: opencode.F(opencode.FilePartSourceTextParam{
				Start: opencode.F(part.File.Source.Text.Start),
				End:   opencode.F(part.File.Source.Text.End),
				Value: opencode.F(part.File.Source.Text.Value),
			}),
		}
	}
	return opencode.FilePartInputParam{
		Type:     opencode.F(opencode.FilePartInputTypeFile),
		URL:      opencode.F(fileURL),
		Mime:     opencode.F(mimeType),
		Filename: opencode.F(filename),
		Source:   opencode.F(source),
	}, nil
}

func mimeTypeForPath(path string) string {
	if detected := mime.TypeByExtension(filepath.Ext(path)); detected != "" {
		return detected
	}
	return "text/plain"
}

func localFileURL(path string) (string, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return (&url.URL{Scheme: "file", Path: filepath.ToSlash(absPath)}).String(), nil
}

func (l LocalBackend) createOpencodeSession(ctx context.Context, config conf.OpenCodeConfig, worktreePath string) (string, error) {
	return newOpencodeClient(config).CreateSession(ctx, worktreePath)
}

func (l LocalBackend) latestOpencodeSessionID(ctx context.Context, config conf.OpenCodeConfig, worktreePath string) (string, error) {
	return newOpencodeClient(config).LatestSessionID(ctx, worktreePath)
}

func (l LocalBackend) seedOpencodeMessage(ctx context.Context, config conf.OpenCodeConfig, sessionID string, directory string, model string, agentName string, message *messages.Message) error {
	return newOpencodeClient(config).SendPrompt(ctx, sessionID, directory, model, agentName, message, true)
}

func (l LocalBackend) sendOpencodeMessage(ctx context.Context, config conf.OpenCodeConfig, sessionID string, directory string, model string, agentName string, message *messages.Message) error {
	return newOpencodeClient(config).SendPrompt(ctx, sessionID, directory, model, agentName, message, false)
}

func (l LocalBackend) sendOpencodeCommand(ctx context.Context, config conf.OpenCodeConfig, sessionID string, directory string, model string, agentName string, command *messages.CommandInvocation) error {
	return newOpencodeClient(config).SendCommand(ctx, sessionID, directory, model, agentName, command)
}

func (l LocalBackend) sendOpencodeInitialInput(ctx context.Context, config conf.OpenCodeConfig, sessionID string, directory string, model string, agentName string, message *messages.Message, command *messages.CommandInvocation) error {
	if command != nil && command.HasContent() {
		return l.sendOpencodeCommand(ctx, config, sessionID, directory, model, agentName, command)
	}
	return l.sendOpencodeMessage(ctx, config, sessionID, directory, model, agentName, message)
}

func parseOpencodeModel(raw string) (providerID string, modelID string, ok bool) {
	parts := strings.SplitN(strings.TrimSpace(raw), "/", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", false
	}
	return parts[0], parts[1], true
}

func (l LocalBackend) moveGitWorktree(repoPath string, fromPath string, toPath string) error {
	cmd := execCommand("git", "-C", repoPath, "worktree", "move", fromPath, toPath)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to move worktree: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) resetAndCleanWorktree(worktreePath string) error {
	reset := execCommand("git", "-C", worktreePath, "reset", "--hard")
	if output, err := reset.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to reset worktree: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	clean := execCommand("git", "-C", worktreePath, "clean", "-ffd")
	if output, err := clean.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to clean worktree: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) checkoutNewBranch(worktreePath string, branchName string, baseRef string) error {
	cmd := execCommand("git", "-C", worktreePath, "checkout", "-B", branchName, baseRef)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to checkout branch: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) checkoutExistingBranch(worktreePath string, branchName string) error {
	cmd := execCommand("git", "-C", worktreePath, "checkout", branchName)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to checkout branch: %s: %s", err.Error(), strings.TrimSpace(string(output)))
	}
	return nil
}

func (l LocalBackend) resolveBaseRef(repoPath string) (string, error) {
	symbolic := execCommand("git", "-C", repoPath, "symbolic-ref", "refs/remotes/origin/HEAD")
	if output, err := symbolic.CombinedOutput(); err == nil {
		ref := strings.TrimSpace(string(output))
		if ref != "" {
			return ref, nil
		}
	}
	for _, ref := range []string{
		"refs/remotes/origin/main",
		"refs/remotes/origin/master",
		"refs/heads/main",
		"refs/heads/master",
	} {
		check := execCommand("git", "-C", repoPath, "show-ref", "--verify", "--quiet", ref)
		if err := check.Run(); err == nil {
			return ref, nil
		}
	}
	return "HEAD", nil
}
