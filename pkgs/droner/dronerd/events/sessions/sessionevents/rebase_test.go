package sessionevents

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	coredb "github.com/Oudwins/droner/pkgs/droner/dronerd/db"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventtypes"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/pullrequests/pullrequestevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/agentevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/sessionslog"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/backends"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/remote"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

type rebaseTestBackend struct {
	remoteTestBackend
	rebaseCalls     int
	agentCalls      int
	conflicts       bool
	rebaseErr       error
	agentErr        error
	agentConfig     backends.AgentConfig
	config          conf.AutoRebaseConfig
	expectedHeadSHA string
	onRebase        func()
	onResume        func()
}

func (b *rebaseTestBackend) RebaseSession(_ context.Context, _ sessions.State, config conf.AutoRebaseConfig, expectedHeadSHA string) (bool, error) {
	b.rebaseCalls++
	b.config = config
	b.expectedHeadSHA = expectedHeadSHA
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
	dataDir := t.TempDir()
	log, err := sessionslog.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = log.Close() })
	db, err := coredb.OpenSQLiteDB(coredb.DBPath(dataDir))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	prs := pullrequestevents.NewSQLitePullRequestSnapshotStore(coredb.New(db))
	store := backends.NewStore(&config)
	backend := &rebaseTestBackend{conflicts: true}
	store.Register(backend)
	s := New(log, nil, prs, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), &config, store)
	appendRebaseTestEvent(t, s, eventtypes.SessionQueued, newQueuedPayload(CreateSessionInput{StreamID: "rebase", Harness: conf.HarnessOpenCode, BackendID: conf.BackendLocal, RepoPath: "/repo", AgentConfigJSON: `{"model":"provider/original","agentName":"plan","command":{"name":"old-command"}}`}))
	appendRebaseTestEvent(t, s, eventtypes.SessionEnrichmentSucceeded, newEnrichmentSucceededPayload("feature", "repo#feature", "/worktree"))
	appendRebaseTestEvent(t, s, eventtypes.SessionReady, branchPayload{Branch: "feature"})
	appendRebaseTestEvent(t, s, eventtypes.SessionPRLinked, sessionPRLinkedPayload{PRStreamID: "github:owner/repo#42", PRNumber: 42, State: "open"})
	evt := updateRebaseTestPR(t, s, remote.PullRequestSnapshot{Provider: "github", RepoOwner: "owner", RepoName: "repo", Number: 42, HeadSHA: "head", BaseSHA: "base", BaseRef: "main", State: "open", MergeableState: "dirty"})
	return s, backend, evt
}

func updateRebaseTestPR(t *testing.T, s *System, pr remote.PullRequestSnapshot) eventlog.Envelope {
	t.Helper()
	if err := s.pullRequests.(pullrequestevents.PullRequestSnapshotStore).Upsert(context.Background(), pr, time.Now()); err != nil {
		t.Fatal(err)
	}
	return appendRebaseTestEvent(t, s, eventtypes.SessionPRUpdated, map[string]string{"prStreamId": rebaseTestState(t, s).PRStreamID})
}

func rebaseTestPR(t *testing.T, s *System) remote.PullRequestSnapshot {
	t.Helper()
	pr, found, err := s.pullRequests.Load(context.Background(), rebaseTestState(t, s).PRStreamID)
	if err != nil || !found {
		t.Fatalf("load linked PR: found=%v, err=%v", found, err)
	}
	return pr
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
	if backend.expectedHeadSHA != "head" || !strings.Contains(text, "origin/main") || !strings.Contains(text, "--force-with-lease=refs/heads/feature:head") {
		t.Fatalf("prompt: %s", text)
	}
	if err := s.appendAgentState(context.Background(), state, agentevents.StateIdle); err != nil {
		t.Fatal(err)
	}
	// A fresh process must use the persisted attempt, not an in-memory guard.
	restarted := New(s.log, nil, s.pullRequests, nil, s.logger, s.config, s.backends)
	if err := restarted.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 1 {
		t.Fatal("repeated a completed attempt")
	}
	pr := rebaseTestPR(t, s)
	pr.BaseSHA = "new-main"
	evt = updateRebaseTestPR(t, s, pr)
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
	evt = updateRebaseTestPR(t, s, pr)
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

func TestAutoRebaseReadsLatestPRWhenSessionBecomesIdle(t *testing.T) {
	s, backend, evt := newRebaseTestSystem(t)
	appendRebaseTestEvent(t, s, eventtypes.SessionAgentBusy, branchPayload{Branch: "feature"})
	if err := s.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	pr := rebaseTestPR(t, s)
	mergeable := true
	pr.Mergeable, pr.MergeableState = &mergeable, "blocked"
	pr.RequestedReviewers = []string{"reviewer"}
	updateRebaseTestPR(t, s, pr)
	idle := appendRebaseTestEvent(t, s, eventtypes.SessionAgentIdle, branchPayload{Branch: "feature"})
	if err := s.handleAutoRebase(context.Background(), idle); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 0 {
		t.Fatal("rebased using stale conflict state")
	}

	mergeable = false
	pr.MergeableState = "unknown"
	evt = updateRebaseTestPR(t, s, pr)
	if err := s.handleAutoRebase(context.Background(), evt); err != nil {
		t.Fatal(err)
	}
	if backend.rebaseCalls != 1 {
		t.Fatal("did not rebase on GitHub's explicit mergeable=false")
	}
}

type pullRequestReaderFunc func(context.Context, string) (remote.PullRequestSnapshot, bool, error)

func (f pullRequestReaderFunc) Load(ctx context.Context, streamID string) (remote.PullRequestSnapshot, bool, error) {
	return f(ctx, streamID)
}

func TestAutoRebaseRequiresCurrentLinkedPR(t *testing.T) {
	for _, scenario := range []string{"missing", "read-error", "closed-before-claim", "head-changed-before-claim", "relinked-before-claim", "old-notification"} {
		t.Run(scenario, func(t *testing.T) {
			s, backend, evt := newRebaseTestSystem(t)
			reader := s.pullRequests
			reads := 0
			readErr := errors.New("PR store unavailable")
			if scenario == "old-notification" {
				appendRebaseTestEvent(t, s, eventtypes.SessionPRLinked, sessionPRLinkedPayload{PRStreamID: "github:owner/repo#43", PRNumber: 43})
			}
			s.pullRequests = pullRequestReaderFunc(func(ctx context.Context, streamID string) (remote.PullRequestSnapshot, bool, error) {
				reads++
				pr, found, err := reader.Load(ctx, streamID)
				switch scenario {
				case "missing":
					return remote.PullRequestSnapshot{}, false, nil
				case "read-error":
					return remote.PullRequestSnapshot{}, false, readErr
				case "closed-before-claim":
					if reads == 2 {
						pr.State = "closed"
					}
				case "head-changed-before-claim":
					if reads == 2 {
						pr.HeadSHA = "new-head"
					}
				case "relinked-before-claim":
					if reads == 1 {
						appendRebaseTestEvent(t, s, eventtypes.SessionPRLinked, sessionPRLinkedPayload{PRStreamID: "github:owner/repo#43", PRNumber: 43})
					}
				case "old-notification":
					if streamID != "github:owner/repo#43" {
						t.Fatalf("looked up old PR: %s", streamID)
					}
				}
				return pr, found, err
			})
			err := s.handleAutoRebase(context.Background(), evt)
			if scenario == "read-error" {
				if !errors.Is(err, readErr) {
					t.Fatalf("err=%v, want %v", err, readErr)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			state := rebaseTestState(t, s)
			if backend.rebaseCalls != 0 || len(state.RebaseAttempts) != 0 || state.PublicState != sessions.PublicStateActiveIdle {
				t.Fatalf("claimed an ineligible PR: calls=%d, state=%+v", backend.rebaseCalls, state)
			}
		})
	}
}

func TestAutoRebaseEligibility(t *testing.T) {
	for _, scenario := range []string{"disabled", "draft", "clean", "unknown", "review-required", "failing-checks", "closed", "closed-at", "merged", "other-base", "completing", "deleted"} {
		t.Run(scenario, func(t *testing.T) {
			s, backend, evt := newRebaseTestSystem(t)
			pr := rebaseTestPR(t, s)
			switch scenario {
			case "disabled":
				s.config.Sessions.AutoRebase.Enabled = false
			case "draft":
				pr.Draft = true
			case "clean":
				mergeable := true
				pr.Mergeable, pr.MergeableState = &mergeable, "clean"
			case "unknown":
				pr.Mergeable, pr.MergeableState = nil, "unknown"
			case "review-required", "failing-checks":
				mergeable := true
				pr.Mergeable, pr.MergeableState = &mergeable, "blocked"
				if scenario == "failing-checks" {
					pr.MergeableState = "unstable"
					pr.CI.State = "failing"
				} else {
					pr.RequestedReviewers = []string{"reviewer"}
				}
			case "closed":
				pr.State = "closed"
			case "closed-at":
				now := time.Now()
				pr.ClosedAt = &now
			case "other-base":
				pr.BaseRef = "develop"
			case "merged":
				now := time.Now()
				pr.MergedAt = &now
			case "completing":
				appendRebaseTestEvent(t, s, eventtypes.SessionCompletionRequested, branchPayload{})
			case "deleted":
				appendRebaseTestEvent(t, s, eventtypes.SessionDeletionSuccess, branchPayload{})
			}
			evt = updateRebaseTestPR(t, s, pr)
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
	pr := rebaseTestPR(t, s)
	pr.Draft, pr.BaseRef = true, "develop"
	evt := updateRebaseTestPR(t, s, pr)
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
	appendRebaseTestEvent(t, s, eventtypes.SessionPRLinked, sessionPRLinkedPayload{PRStreamID: "github:owner/repo#42", PRNumber: 42, State: "open"})
	updateRebaseTestPR(t, s, remote.PullRequestSnapshot{Provider: "github", RepoOwner: "owner", RepoName: "repo", Number: 42, HeadSHA: "head", BaseSHA: "base", BaseRef: "main", MergeableState: "dirty", State: "open"})
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("resolver was not started by the subscription")
	}
	waitForPublicState(t, s, "feature", sessions.PublicStateActiveBusy)
	if backend.agentConfig.Harness != conf.HarnessPi {
		t.Fatal("did not retain Pi harness")
	}
	assertEventOrder(t, loadEventTypes(t, dataDir, "rebase"), eventtypes.SessionPRUpdated, eventtypes.SessionRebaseStarted, eventtypes.SessionRebaseFinished)
	if err := s.ReportAgentState(context.Background(), "rebase", conf.HarnessPi, agentevents.StateIdle); err != nil {
		t.Fatal(err)
	}
	waitForPublicState(t, s, "feature", sessions.PublicStateActiveIdle)
}
