package sessionevents

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventtypes"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/agentevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/backends"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/remote"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

type PullRequestReader interface {
	Load(ctx context.Context, streamID string) (remote.PullRequestSnapshot, bool, error)
}

type rebasePayload struct {
	PRStreamID     string `json:"prStreamId"`
	Key            string `json:"key"`
	Remote         string `json:"remote,omitempty"`
	BaseBranch     string `json:"baseBranch,omitempty"`
	Conflicts      bool   `json:"conflicts,omitempty"`
	AgentRequested bool   `json:"agentRequested,omitempty"`
	Error          string `json:"error,omitempty"`
}

func (s *System) handleAutoRebase(ctx context.Context, evt eventlog.Envelope) error {
	if s.config == nil {
		return nil
	}
	config := s.config.Sessions.AutoRebase
	state, err := s.loadSessionState(ctx, string(evt.StreamID))
	if err != nil {
		return err
	}
	if evt.Type == eventtypes.SessionReady && state.RebaseInProgress {
		return s.recordRebase(ctx, evt, eventtypes.SessionRebaseFailed, rebasePayload{PRStreamID: state.PRStreamID, Key: state.LastRebaseKey, Error: "automatic rebase interrupted by server restart; inspect the worktree before continuing"})
	}
	if !config.Enabled || state.PRStreamID == "" {
		return nil
	}
	pr, found, err := s.pullRequests.Load(ctx, state.PRStreamID)
	if err != nil {
		return err
	}
	if !found || !shouldAutoRebase(state, pr, config) {
		return nil
	}
	config.BaseBranch = pr.BaseRef
	backend, err := s.backends.Get(conf.BackendID(state.BackendID))
	if err != nil {
		return err
	}
	rebaser, ok := backend.(backends.SessionRebaser)
	if !ok {
		return nil
	}
	payload := rebasePayload{PRStreamID: state.PRStreamID, Key: rebaseKey(pr), Remote: config.Remote, BaseBranch: config.BaseBranch}
	claimed, err := s.claimRebase(ctx, evt, payload, config)
	if err != nil || !claimed {
		return err
	}
	fail := func(cause error) error {
		payload.Error = cause.Error()
		payload.AgentRequested = false
		return s.recordRebase(ctx, evt, eventtypes.SessionRebaseFailed, payload)
	}
	operationCtx, cancel := context.WithTimeout(ctx, time.Duration(config.TimeoutSeconds)*time.Second)
	defer cancel()
	payload.Conflicts, err = rebaser.RebaseSession(operationCtx, state, config, pr.HeadSHA)
	if err != nil {
		return fail(err)
	}
	if !payload.Conflicts || !config.ResolveConflicts {
		return s.recordRebase(ctx, evt, eventtypes.SessionRebaseFinished, payload)
	}
	// Completion/deletion can be requested while git is running.
	current, err := s.loadSessionState(ctx, state.StreamID)
	if err != nil {
		return err
	}
	if current.LifecycleState != sessions.LifecycleStateReady {
		return fail(fmt.Errorf("session stopped before conflict resolution could start"))
	}
	agentConfig, err := s.agentConfigFromJSON(conf.HarnessID(state.Harness), state.AgentConfig)
	if err != nil {
		return fail(err)
	}
	if config.Model != "" {
		agentConfig.Model = config.Model
	}
	agentConfig.AgentName = config.AgentName
	agentConfig.Command = nil
	pushInstruction := "Do not push the rebased branch."
	if config.Push {
		pushInstruction = fmt.Sprintf("After the rebase and tests succeed, push the branch with git push %s -- %s %s.", shellQuote("--force-with-lease=refs/heads/"+state.Branch+":"+pr.HeadSHA), shellQuote(config.Remote), shellQuote("HEAD:refs/heads/"+state.Branch))
	}
	prompt := strings.NewReplacer("{branch}", state.Branch, "{baseBranch}", config.BaseBranch, "{remote}", config.Remote, "{pushInstruction}", pushInstruction).Replace(config.Prompt)
	agentConfig.Message = &messages.Message{Parts: []messages.MessagePart{messages.NewTextPart(prompt)}}
	// Release the git reservation before dispatch so even a fast agent's idle
	// notification is observed. The session stays busy until its harness reports idle.
	payload.AgentRequested = true
	if err := s.recordRebase(ctx, evt, eventtypes.SessionRebaseFinished, payload); err != nil {
		return err
	}
	if err := rebaser.ResumeAgent(operationCtx, state, agentConfig); err != nil {
		return fail(err)
	}
	return nil
}

func (s *System) recordRebase(ctx context.Context, cause eventlog.Envelope, eventType eventlog.EventType, payload rebasePayload) error {
	s.agentStateMu.Lock()
	defer s.agentStateMu.Unlock()
	return s.recordRebaseLocked(ctx, cause, eventType, payload)
}

func shouldAutoRebase(state sessions.State, pr remote.PullRequestSnapshot, config conf.AutoRebaseConfig) bool {
	conflicts := pr.MergeableState == "dirty" || (pr.Mergeable != nil && !*pr.Mergeable)
	return config.Enabled && state.LifecycleState == sessions.LifecycleStateReady &&
		state.PublicState == sessions.PublicStateActiveIdle && !state.RebaseInProgress &&
		pr.State == "open" && pr.ClosedAt == nil && pr.MergedAt == nil &&
		conflicts && pr.HeadSHA != "" && pr.BaseRef != "" &&
		(!pr.Draft || config.IncludeDrafts) && (config.BaseBranch == "" || config.BaseBranch == pr.BaseRef) &&
		!state.RebaseAttempts[rebaseKey(pr)]
}

func rebaseKey(pr remote.PullRequestSnapshot) string {
	return fmt.Sprintf("%d:%s:%s:%s", pr.Number, pr.HeadSHA, pr.BaseRef, pr.BaseSHA)
}

func (s *System) claimRebase(ctx context.Context, cause eventlog.Envelope, payload rebasePayload, config conf.AutoRebaseConfig) (bool, error) {
	s.agentStateMu.Lock()
	defer s.agentStateMu.Unlock()
	state, err := s.loadSessionState(ctx, string(cause.StreamID))
	if err != nil {
		return false, err
	}
	if state.PRStreamID != payload.PRStreamID {
		return false, nil
	}
	pr, found, err := s.pullRequests.Load(ctx, state.PRStreamID)
	if err != nil {
		return false, err
	}
	if !found || !shouldAutoRebase(state, pr, config) || rebaseKey(pr) != payload.Key {
		return false, nil
	}
	err = s.recordRebaseLocked(ctx, cause, eventtypes.SessionRebaseStarted, payload)
	return err == nil, err
}

func (s *System) recordRebaseLocked(ctx context.Context, cause eventlog.Envelope, eventType eventlog.EventType, payload rebasePayload) error {
	_, err := s.appendEvent(ctx, string(cause.StreamID), eventType, payload, string(cause.ID), string(cause.StreamID))
	if err == nil {
		state := agentevents.StateIdle
		if eventType == eventtypes.SessionRebaseStarted || payload.AgentRequested {
			state = agentevents.StateBusy
		}
		s.agentStates[string(cause.StreamID)] = state
	}
	return err
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'"
}
