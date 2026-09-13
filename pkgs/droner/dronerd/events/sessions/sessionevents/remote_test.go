package sessionevents

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	coredb "github.com/Oudwins/droner/pkgs/droner/dronerd/db"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventlogs"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventtypes"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/pullrequests/pullrequestevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/sessionslog"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/backends"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
)

type remoteTestBackend struct {
	worktreeRoot string

	createHydrateStatus coredb.SessionStatus
	mu                  sync.Mutex
	createCalls         int
	hydrateCalls        int
	completeCalls       int
	deleteCalls         int
}

func (b *remoteTestBackend) ID() conf.BackendID {
	return conf.BackendLocal
}

func (b *remoteTestBackend) CreateSession(ctx context.Context, session sessions.State, agentConfig backends.AgentConfig, opts ...backends.CreateSessionOptions) error {
	b.mu.Lock()
	b.createCalls++
	b.mu.Unlock()
	if len(opts) > 0 && opts[0].NextReusableWorktree != nil {
		candidate, err := opts[0].NextReusableWorktree(ctx)
		if err != nil {
			return err
		}
		if candidate != nil && opts[0].MarkReusableWorktreeDeletion != nil {
			opts[0].MarkReusableWorktreeDeletion(*candidate)
		}
	}
	return nil
}

func (b *remoteTestBackend) HydrateSession(ctx context.Context, session sessions.State, agentConfig backends.AgentConfig) (backends.HydrationResult, error) {
	b.mu.Lock()
	b.hydrateCalls++
	status := b.createHydrateStatus
	b.mu.Unlock()
	if status == "" {
		status = coredb.SessionStatusActiveIdle
	}
	return backends.HydrationResult{Status: status}, nil
}

func (b *remoteTestBackend) CompleteSession(ctx context.Context, session sessions.State) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.completeCalls++
	return nil
}

func (b *remoteTestBackend) DeleteSession(ctx context.Context, session sessions.State) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.deleteCalls++
	return nil
}

func (b *remoteTestBackend) CompleteCalls() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.completeCalls
}

func (b *remoteTestBackend) CreateCalls() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.createCalls
}

func (b *remoteTestBackend) HydrateCalls() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.hydrateCalls
}

func newRemoteTestSystem(t *testing.T, configure ...func(*conf.Config)) (*System, *remoteTestBackend, string, context.CancelFunc) {
	t.Helper()

	dataDir := t.TempDir()
	worktreeDir := filepath.Join(dataDir, "worktrees")
	if err := os.MkdirAll(worktreeDir, 0o755); err != nil {
		t.Fatalf("MkdirAll worktrees: %v", err)
	}

	config := &conf.Config{
		Sessions: conf.SessionsConfig{
			Harness: conf.SessionHarnessConfig{
				Defaults: conf.SessionHarnessDefaultsConfig{Selected: conf.HarnessOpenCode},
				Providers: conf.SessionHarnessProvidersConfig{
					OpenCode: conf.OpenCodeConfig{DefaultModel: "default-model", Hostname: "127.0.0.1", Port: 4096},
				},
			},
			Backends: conf.BackendsConfig{
				Default: conf.BackendLocal,
				Local:   conf.LocalBackendConfig{WorktreeDir: worktreeDir},
			},
		},
	}

	for _, apply := range configure {
		apply(config)
	}
	store := backends.NewStore(config)
	backend := &remoteTestBackend{worktreeRoot: worktreeDir}
	store.Register(backend)

	db, err := coredb.OpenSQLiteDB(coredb.DBPath(dataDir))
	if err != nil {
		t.Fatalf("OpenSQLiteDB: %v", err)
	}
	queries := coredb.New(db)
	eventLogs, err := eventlogs.Open(dataDir)
	if err != nil {
		_ = db.Close()
		t.Fatalf("eventlogs.Open: %v", err)
	}
	sessionsLog, err := eventLogs.Sessions()
	if err != nil {
		_ = eventLogs.Close()
		_ = db.Close()
		t.Fatalf("Sessions log: %v", err)
	}
	system := New(sessionsLog, NewSQLiteProjectionStore(queries), pullrequestevents.NewSQLitePullRequestSnapshotStore(queries), eventLogs.SessionResetter(), slog.New(slog.NewJSONHandler(io.Discard, nil)), config, store)

	ctx, cancel := context.WithCancel(context.Background())
	system.Start(ctx)
	t.Cleanup(func() {
		cancel()
		_ = system.Close()
		_ = eventLogs.Close()
		_ = db.Close()
	})

	return system, backend, dataDir, cancel
}

func waitForPublicState(t *testing.T, system *System, branch string, want sessions.PublicState) sessions.State {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ref, err := system.LookupSessionByBranch(context.Background(), branch)
		if err == nil && ref.PublicState == want {
			return ref
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("session %s did not reach state %s", branch, want)
	return sessions.State{}
}

func loadEventTypes(t *testing.T, dataDir string, streamID string) []eventlog.EventType {
	t.Helper()
	log, err := sessionslog.Open(dataDir)
	if err != nil {
		t.Fatalf("sessionslog.Open: %v", err)
	}
	defer func() { _ = log.Close() }()

	events, err := log.LoadStream(context.Background(), eventlog.StreamID(streamID), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream: %v", err)
	}
	types := make([]eventlog.EventType, 0, len(events))
	for _, evt := range events {
		types = append(types, evt.Type)
	}
	return types
}

func assertEventOrder(t *testing.T, got []eventlog.EventType, want ...eventlog.EventType) {
	t.Helper()
	pos := 0
	for _, eventType := range got {
		if pos < len(want) && eventType == want[pos] {
			pos++
		}
	}
	if pos != len(want) {
		t.Fatalf("expected ordered subsequence %v in %v", want, got)
	}
}

func TestHydrateRequestsRestartProvisioningForReadySession(t *testing.T) {
	system, backend, dataDir, _ := newRemoteTestSystem(t)

	const (
		streamID = "stream-hydrate-1"
		branch   = "hydrate-branch"
	)

	if _, err := system.CreateSession(context.Background(), CreateSessionInput{
		StreamID:        streamID,
		Harness:         conf.HarnessOpenCode,
		RequestedBranch: branch,
		BackendID:       conf.BackendLocal,
		RepoPath:        "/tmp/repo",
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	waitForPublicState(t, system, branch, sessions.PublicStateActiveIdle)
	beforeCreateCalls := backend.CreateCalls()
	if beforeCreateCalls == 0 {
		t.Fatal("expected initial create provisioning to run")
	}

	if err := system.Hydrate(context.Background()); err != nil {
		t.Fatalf("Hydrate: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if backend.HydrateCalls() > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if backend.HydrateCalls() == 0 {
		t.Fatal("expected hydrate session to be called for ready session")
	}
	if backend.CreateCalls() != beforeCreateCalls {
		t.Fatalf("expected no additional create provisioning for ready session, create calls before=%d after=%d", beforeCreateCalls, backend.CreateCalls())
	}

	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		eventTypes := loadEventTypes(t, dataDir, streamID)
		pos := 0
		want := []eventlog.EventType{
			eventtypes.SessionQueued,
			eventtypes.SessionReady,
			eventtypes.SessionHydrationRequested,
			eventtypes.SessionEnvironmentProvisioningStarted,
			eventtypes.SessionEnvironmentProvisioningSuccess,
			eventtypes.SessionReady,
		}
		for _, eventType := range eventTypes {
			if pos < len(want) && eventType == want[pos] {
				pos++
			}
		}
		if pos == len(want) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected hydration restart event sequence for %s", streamID)
}

func TestCreateSessionRequestsDeletionForReusedCompletedCandidate(t *testing.T) {
	system, backend, dataDir, _ := newRemoteTestSystem(t)

	if _, err := system.CreateSession(context.Background(), CreateSessionInput{
		StreamID:        "old-stream",
		Harness:         conf.HarnessOpenCode,
		RequestedBranch: "old-branch",
		BackendID:       conf.BackendLocal,
		RepoPath:        "/tmp/repo",
	}); err != nil {
		t.Fatalf("CreateSession old: %v", err)
	}
	waitForPublicState(t, system, "old-branch", sessions.PublicStateActiveIdle)
	if _, err := system.RequestCompletion(context.Background(), "old-branch"); err != nil {
		t.Fatalf("RequestCompletion old: %v", err)
	}
	waitForPublicState(t, system, "old-branch", sessions.PublicStateCompleted)

	if _, err := system.CreateSession(context.Background(), CreateSessionInput{
		StreamID:        "new-stream",
		Harness:         conf.HarnessOpenCode,
		RequestedBranch: "new-branch",
		BackendID:       conf.BackendLocal,
		RepoPath:        "/tmp/repo",
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	waitForPublicState(t, system, "new-branch", sessions.PublicStateActiveIdle)
	waitForPublicState(t, system, "old-branch", sessions.PublicStateDeleted)

	if backend.deleteCalls != 1 {
		t.Fatalf("expected old reused session delete to run once, got %d", backend.deleteCalls)
	}

	eventTypes := loadEventTypes(t, dataDir, "old-stream")
	assertEventOrder(t, eventTypes,
		eventtypes.SessionDeletionRequested,
		eventtypes.SessionDeletionStarted,
		eventtypes.SessionDeletionSuccess,
	)
}
