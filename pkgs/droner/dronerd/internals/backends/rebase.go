package backends

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
)

type SessionRebaser interface {
	RebaseSession(context.Context, sessions.State, conf.AutoRebaseConfig, string) (bool, error)
	ResumeAgent(context.Context, sessions.State, AgentConfig) error
}

// RebaseSession leaves a conflicting rebase in place for the resolver.
func (l LocalBackend) RebaseSession(ctx context.Context, session sessions.State, config conf.AutoRebaseConfig, expectedHeadSHA string) (bool, error) {
	git := func(args ...string) (string, error) {
		command := exec.CommandContext(ctx, "git", args...)
		command.Dir = session.WorktreePath
		command.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true")
		output, err := command.CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
		}
		return strings.TrimSpace(string(output)), nil
	}
	if session.WorktreePath == "" {
		return false, errors.New("session worktree is required")
	}
	if _, err := git("check-ref-format", "refs/heads/"+config.BaseBranch); err != nil {
		return false, err
	}
	branch, err := git("symbolic-ref", "--short", "HEAD")
	if err != nil {
		return false, err
	}
	if branch != session.Branch || branch == config.BaseBranch {
		return false, errors.New("worktree is not on the session feature branch")
	}
	for _, operation := range []string{"rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"} {
		path, err := git("rev-parse", "--git-path", operation)
		if err != nil {
			return false, err
		}
		if !filepath.IsAbs(path) {
			path = filepath.Join(session.WorktreePath, path)
		}
		if _, err := os.Stat(path); err == nil {
			return false, fmt.Errorf("worktree already has an unfinished git operation: %s", operation)
		} else if !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
	}
	clean := func() error {
		status, err := git("status", "--porcelain")
		if err != nil {
			return err
		}
		if status != "" {
			return errors.New("worktree has uncommitted changes")
		}
		return nil
	}
	if err := clean(); err != nil {
		return false, err
	}
	if _, err := git("fetch", "--no-tags", "--", config.Remote, "refs/heads/"+config.BaseBranch); err != nil {
		return false, err
	}
	base, err := git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
	if err != nil {
		return false, err
	}
	if err := clean(); err != nil {
		return false, err
	}
	if _, err := git("-c", "rebase.autoStash=false", "rebase", base); err != nil {
		unmerged, statusErr := git("diff", "--name-only", "--diff-filter=U")
		if statusErr == nil && unmerged != "" {
			return true, nil
		}
		return false, err
	}
	if config.Push {
		_, err = git("push", "--force-with-lease=refs/heads/"+session.Branch+":"+expectedHeadSHA, "--", config.Remote, "HEAD:refs/heads/"+session.Branch)
	}
	return false, err
}

func (l LocalBackend) ResumeAgent(ctx context.Context, session sessions.State, agentConfig AgentConfig) error {
	switch agentConfig.Harness {
	case conf.HarnessOpenCode:
		if err := l.ensureOpencodeServer(ctx, session.WorktreePath, agentConfig.Opencode); err != nil {
			return err
		}
		id, err := l.latestOpencodeSessionID(ctx, agentConfig.Opencode, session.WorktreePath)
		if err != nil {
			return err
		}
		if id == "" {
			id, err = l.createOpencodeSession(ctx, agentConfig.Opencode, session.WorktreePath)
			if err != nil {
				return err
			}
		}
		return l.sendOpencodeMessage(ctx, agentConfig.Opencode, id, session.WorktreePath, agentConfig.Model, agentConfig.AgentName, agentConfig.Message)
	case conf.HarnessPi:
		piPath, extensionPath, err := resolvePiRuntime()
		if err != nil {
			return err
		}
		inputPath, err := writePiInput(session.StreamID, agentConfig)
		if err != nil {
			return err
		}
		// Restart the idle Pi pane with --continue, retaining its conversation and
		// using the configured resolver model and the normal state-reporting extension.
		command := exec.CommandContext(ctx, "tmux", "respawn-pane", "-k", "-t", "="+session.TmuxSessionName+":pi", "-c", session.WorktreePath, "sh", "-lc", tmuxPiAttachCommand(piPath, extensionPath, inputPath, session, agentConfig))
		if output, err := command.CombinedOutput(); err != nil {
			_ = os.Remove(inputPath)
			return fmt.Errorf("resume pi agent: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	default:
		return fmt.Errorf("unsupported harness %q", agentConfig.Harness)
	}
}
