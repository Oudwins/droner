package sessionevents

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventtypes"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/agentevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/sessionslog"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/backends"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

type rebaseTestBackend struct {
	remoteTestBackend
	rebaseCalls int
	agentCalls  int
	conflicts   bool
	rebaseErr   error
	agentErr    error
	agentConfig backends.AgentConfig
	config      conf.AutoRebaseConfig
	onRebase    func()
	onResume    func()
}

func (b *rebaseTestBackend) RebaseSession(_ context.Context, _ sessions.State, config conf.AutoRebaseConfig) (bool, error) {
	b.rebaseCalls++
	b.config = config
	if b.onRebase != nil {
		b.onRebase()
	}
	return b.conflicts, b.rebaseErr
}

func (b *rebaseTestBackend) ResumeAgent(_ context.Context, _ sessions.State, config backends.AgentConfig) error {
	b.agentCalls++
	b.agentConfig = config
	if b.onResume != nil {
		b.onResume()
	}
	return b.agentErr
}

func newRebaseTestSystem(t *testing.T) (*System, *rebaseTestBackend, eventlog.Envelope) {
	t.Helper()
	var config conf.Config
	if err := conf.ConfigSchema.Parse(map[string]any{}, &config); err != nil {
		t.Fatal(err)
	}
	log, err := sessionslog.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = log.Close() })
	store := backends.NewStore(&config)
	backend := &rebaseTestBackend{conflicts: true}
	store.Register(backend)
	s := New(log, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), &config, store)
	appendRebaseTestEvent(t, s, eventtypes.SessionQueued, newQueuedPayload(CreateSessionInput{StreamID: "rebase", Harness: conf.HarnessOpenCode, BackendID: conf.BackendLocal, RepoPath: "/repo", AgentConfigJSON: `{"model":"provider/original","agentName":"plan","command":{"name":"old-command"}}`}))
	appendRebaseTestEvent(t, s, eventtypes.SessionEnrichmentSucceeded, newEnrichmentSucceededPayload("feature", "repo#feature", "/worktree"))
	appendRebaseTestEvent(t, s, eventtypes.SessionReady, branchPayload{Branch: "feature"})
	evt := appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, sessions.PRMergeability{Number: 42, HeadSHA: "head", BaseSHA: "base", BaseRef: "main", Open: true, Conflicts: true})
	return s, backend, evt
}

func appendRebaseTestEvent(t *testing.T, s *System, kind eventlog.EventType, payload any) eventlog.Envelope {
	t.Helper()
	evt, err := s.appendEvent(context.Background(), "rebase", kind, payload, "", "rebase")
	if err != nil {
		t.Fatal(err)
	}
	return evt
}

func rebaseTestState(t *testing.T, s *System) sessions.State {
	t.Helper()
	state, err := s.loadSessionState(context.Background(), "rebase")
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func TestAutoRebaseResolvesConflictsAndDeduplicatesAcrossRestart(t *testing.T) {
	s, backend, evt := newRebaseTestSystem(t)
	s.config.Sessions.AutoRebase.Model = "provider/resolver"
	s.config.Sessions.AutoRebase.AgentName = "resolve"
	s.config.Sessions.AutoRebase.Push = true
	backend.onRebase = func() {
		state := rebaseTestState(t, s)
		if state.PublicState != sessions.PublicStateActiveBusy || !state.RebaseInProgress {
			t.Fatalf("not reserved: %+v", state)
		}
		if err := s.appendAgentState(context.Background(), state, agentevents.StateIdle); err != nil {
			t.Fatal(err)
		}
		if rebaseTestState(t, s).PublicState != sessions.PublicStateActiveBusy {
			t.Fatal("idle heartbeat released reservation")
		}
	}
	if err := s.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	state := rebaseTestState(t, s)
	if backend.rebaseCalls != 1 || backend.agentCalls != 1 || state.PublicState != sessions.PublicStateActiveBusy || state.RebaseInProgress {
		t.Fatalf("unexpected result: %+v, backend: %+v", state, backend)
	}
	agent := backend.agentConfig
	if agent.Model != "provider/resolver" || agent.AgentName != "resolve" || agent.Harness != conf.HarnessOpenCode || agent.Command != nil {
		t.Fatalf("agent: %+v", agent)
	}
	text := messages.ToRawText(agent.Message)
	if !strings.Contains(text, "origin/main") || !strings.Contains(text, "--force-with-lease=refs/heads/feature:head") {
		t.Fatalf("prompt: %s", text)
	}
	if err := s.appendAgentState(context.Background(), state, agentevents.StateIdle); err != nil {
		t.Fatal(err)
	}
	// A fresh process must use the persisted attempt, not an in-memory guard.
	restarted := New(s.log, nil, nil, s.logger, s.config, s.backends)
	if err := restarted.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 1 {
		t.Fatal("repeated a completed attempt")
	}
	pr := rebaseTestState(t, s).PRMergeability
	pr.BaseSHA = "new-main"
	evt = appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, pr)
	if err := restarted.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 2 {
		t.Fatal("did not rebase after main changed")
	}
	if err := restarted.appendAgentState(context.Background(), rebaseTestState(t, s), agentevents.StateIdle); err != nil {
		t.Fatal(err)
	}
	pr.BaseSHA = "base"
	evt = appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, pr)
	if err := restarted.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 2 {
		t.Fatal("retried an older revision after a stale observation")
	}
}

func TestAutoRebaseWaitsForIdle(t *testing.T) {
	s, backend, evt := newRebaseTestSystem(t)
	appendRebaseTestEvent(t, s, eventtypes.SessionAgentBusy, branchPayload{Branch: "feature"})
	if err := s.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 0 {
		t.Fatal("rebased busy session")
	}
	idle := appendRebaseTestEvent(t, s, eventtypes.SessionAgentIdle, branchPayload{Branch: "feature"})
	if err := s.handleAutoRebase(context.Background(), idle); err != nil {
		t.Fatal(err)
	}
	if backend.agentCalls != 1 || backend.agentConfig.Model != "provider/original" {
		t.Fatalf("agent: %+v", backend)
	}
}

func TestAutoRebaseEligibility(t *testing.T) {
	for _, scenario := range []string{"disabled", "draft", "clean", "unknown", "closed", "merged", "other-base", "completing", "deleted"} {
		t.Run(scenario, func(t *testing.T) {
			s, backend, evt := newRebaseTestSystem(t)
			pr := rebaseTestState(t, s).PRMergeability
			switch scenario {
			case "disabled":
				s.config.Sessions.AutoRebase.Enabled = false
			case "draft":
				pr.Draft = true
			case "clean":
				pr.Conflicts = false
			case "unknown":
				pr.HeadSHA = ""
			case "closed":
				pr.Open = false
			case "other-base":
				pr.BaseRef = "develop"
			case "merged":
				appendRebaseTestEvent(t, s, eventtypes.SessionPRMerged, sessionPRStateChangedPayload{State: "merged"})
			case "completing":
				appendRebaseTestEvent(t, s, eventtypes.SessionCompletionRequested, branchPayload{})
			case "deleted":
				appendRebaseTestEvent(t, s, eventtypes.SessionDeletionSuccess, branchPayload{})
			}
			evt = appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, pr)
			if err := s.handleAutoRebase(context.Background(), evt); err != nil {
				t.Fatal(err)
			}
			if backend.rebaseCalls != 0 {
				t.Fatal("ineligible session rebased")
			}
		})
	}
}

func TestAutoRebaseOutcomes(t *testing.T) {
	for _, scenario := range []string{"clean-rebase", "resolution-disabled", "git-failure", "agent-failure", "completion-during-rebase", "fast-agent"} {
		t.Run(scenario, func(t *testing.T) {
			s, backend, evt := newRebaseTestSystem(t)
			wantAgent := 0
			wantError := false
			switch scenario {
			case "clean-rebase":
				backend.conflicts = false
			case "resolution-disabled":
				s.config.Sessions.AutoRebase.ResolveConflicts = false
			case "git-failure":
				backend.rebaseErr = errors.New("fetch failed")
				wantError = true
			case "agent-failure":
				backend.agentErr = errors.New("dispatch failed")
				wantAgent = 1
				wantError = true
			case "completion-during-rebase":
				backend.onRebase = func() { appendRebaseTestEvent(t, s, eventtypes.SessionCompletionSuccess, branchPayload{}) }
			case "fast-agent":
				wantAgent = 1
				backend.onResume = func() {
					if err := s.appendAgentState(context.Background(), rebaseTestState(t, s), agentevents.StateIdle); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := s.handleAutoRebase(context.Background(), evt); err != nil {
				t.Fatal(err)
			}
			state := rebaseTestState(t, s)
			wantState := sessions.PublicStateActiveIdle
			if scenario == "completion-during-rebase" {
				wantState = sessions.PublicStateCompleted
			}
			if backend.agentCalls != wantAgent || state.PublicState != wantState || state.RebaseInProgress || (state.LastError != "") != wantError {
				t.Fatalf("state: %+v; agent calls: %d", state, backend.agentCalls)
			}
			if err := s.handleAutoRebase(context.Background(), evt); err != nil {
				t.Fatal(err)
			}
			if backend.rebaseCalls != 1 {
				t.Fatal("retried same observation")
			}
		})
	}
}

func TestAutoRebaseFollowsPRBaseAndIncludesDraftsWhenConfigured(t *testing.T) {
	s, backend, _ := newRebaseTestSystem(t)
	s.config.Sessions.AutoRebase.BaseBranch = ""
	s.config.Sessions.AutoRebase.IncludeDrafts = true
	s.config.Sessions.AutoRebase.Remote = "upstream"
	s.config.Sessions.AutoRebase.Prompt = "Fix {branch} against {remote}/{baseBranch}. {pushInstruction}"
	pr := rebaseTestState(t, s).PRMergeability
	pr.Draft, pr.BaseRef = true, "develop"
	evt := appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, pr)
	if err := s.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.config.BaseBranch != "develop" || messages.ToRawText(backend.agentConfig.Message) != "Fix feature against upstream/develop. Do not push the rebased branch." {
		t.Fatalf("config: %+v; agent: %+v", backend.config, backend.agentConfig)
	}
}

func TestAutoRebaseSubscriptionProjectsBusySession(t *testing.T) {
	s, _, dataDir, _ := newRemoteTestSystem(t, func(config *conf.Config) {
		config.Sessions.AutoRebase = conf.AutoRebaseConfig{Enabled: true, Remote: "origin", BaseBranch: "main", ResolveConflicts: true, TimeoutSeconds: 10, AgentName: "build", Prompt: conf.DefaultRebasePrompt}
	})
	started := make(chan struct{})
	backend := &rebaseTestBackend{conflicts: true, onResume: func() { close(started) }}
	s.backends.Register(backend)
	if _, err := s.CreateSession(context.Background(), CreateSessionInput{StreamID: "rebase", RequestedBranch: "feature", RepoPath: "/repo", BackendID: conf.BackendLocal, Harness: conf.HarnessPi}); err != nil {
		t.Fatal(err)
	}
	waitForPublicState(t, s, "feature", sessions.PublicStateActiveIdle)
	appendRebaseTestEvent(t, s, eventtypes.SessionPRMergeabilityChanged, sessions.PRMergeability{Number: 42, HeadSHA: "head", BaseSHA: "base", BaseRef: "main", Conflicts: true, Open: true})
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("resolver was not started by the subscription")
	}
	waitForPublicState(t, s, "feature", sessions.PublicStateActiveBusy)
	if backend.agentConfig.Harness != conf.HarnessPi {
		t.Fatal("did not retain Pi harness")
	}
	assertEventOrder(t, loadEventTypes(t, dataDir, "rebase"), eventtypes.SessionPRMergeabilityChanged, eventtypes.SessionRebaseStarted, eventtypes.SessionRebaseFinished)
	if err := s.ReportAgentState(context.Background(), "rebase", conf.HarnessPi, agentevents.StateIdle); err != nil {
		t.Fatal(err)
	}
	waitForPublicState(t, s, "feature", sessions.PublicStateActiveIdle)
}
