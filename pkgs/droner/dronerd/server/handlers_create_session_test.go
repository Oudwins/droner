package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/core"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/db"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventlogs"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/sessionevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/backends"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/env"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
	"github.com/Oudwins/droner/pkgs/droner/internals/schemas"
)

type createSessionBackend struct {
	worktreeRoot string
}

func (b *createSessionBackend) ID() conf.BackendID {
	return conf.BackendLocal
}

func (b *createSessionBackend) CreateSession(ctx context.Context, session sessions.State, agentConfig backends.AgentConfig, opts ...backends.CreateSessionOptions) error {
	return nil
}

func (b *createSessionBackend) HydrateSession(ctx context.Context, session sessions.State, agentConfig backends.AgentConfig) (backends.HydrationResult, error) {
	return backends.HydrationResult{Status: db.SessionStatusActiveIdle}, nil
}

func (b *createSessionBackend) CompleteSession(ctx context.Context, session sessions.State) error {
	return nil
}

func (b *createSessionBackend) DeleteSession(ctx context.Context, session sessions.State) error {
	return nil
}

func newEventSourcedCreateSessionTestServer(t *testing.T) (*Server, *db.Queries, string, string) {
	t.Helper()

	dataDir := t.TempDir()
	repoDir := filepath.Join(dataDir, "repo")
	worktreeDir := filepath.Join(dataDir, "worktrees")
	if err := os.MkdirAll(worktreeDir, 0o755); err != nil {
		t.Fatalf("MkdirAll worktrees: %v", err)
	}
	initGitRepo(t, repoDir)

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
			Naming: conf.SessionNamingConfig{Strategy: conf.SessionNamingStrategyRandom},
		},
	}

	projectionConn, err := db.OpenSQLiteDB(db.DBPath(dataDir))
	if err != nil {
		t.Fatalf("OpenSQLiteDB projection db: %v", err)
	}
	projectionQueries := db.New(projectionConn)
	eventLogs, err := eventlogs.Open(dataDir)
	if err != nil {
		_ = projectionConn.Close()
		t.Fatalf("eventlogs.Open: %v", err)
	}
	sessionsLog, err := eventLogs.Sessions()
	if err != nil {
		_ = eventLogs.Close()
		_ = projectionConn.Close()
		t.Fatalf("Sessions log: %v", err)
	}

	store := backends.NewStore(config)
	store.Register(&createSessionBackend{worktreeRoot: worktreeDir})

	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	server := &Server{Base: &core.BaseServer{
		Config:       config,
		Env:          &env.EnvStruct{DATA_DIR: dataDir},
		Logger:       logger,
		DB:           projectionConn,
		Queries:      projectionQueries,
		EventLogs:    eventLogs,
		Sessions:     sessionevents.NewSQLiteProjectionStore(projectionQueries),
		BackendStore: store,
	}}

	events := sessionevents.New(sessionsLog, server.Base.Sessions, server.Base.PRSnapshots, eventLogs.SessionResetter(), server.Base.Logger, server.Base.Config, server.Base.BackendStore)
	server.events = events

	ctx, cancel := context.WithCancel(context.Background())
	server.events.Start(ctx)
	t.Cleanup(func() {
		cancel()
		_ = server.events.Close()
		_ = eventLogs.Close()
		_ = projectionConn.Close()
	})

	return server, projectionQueries, repoDir, dataDir
}

func initGitRepo(t *testing.T, repoDir string) {
	t.Helper()
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("MkdirAll repo: %v", err)
	}
	cmd := exec.Command("git", "init", "-b", "main", repoDir)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init failed: %v: %s", err, output)
	}
}

func TestHandlerCreateSessionHonorsCanceledRequestContext(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	payload, err := json.Marshal(schemas.SessionCreateRequest{
		Path:      repoDir,
		Branch:    schemas.NewSBranch("cancelled-session"),
		BackendID: conf.BackendLocal,
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload)).WithContext(ctx)
	rec := httptest.NewRecorder()

	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
	_, err = projectionQueries.GetCurrentSessionProjectionByBranch(context.Background(), sql.NullString{String: "cancelled-session", Valid: true})
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected no projection row, got err=%v", err)
	}
}

func TestHandlerCreateSessionPersistsStructuredFilePrompt(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	payload, err := json.Marshal(schemas.SessionCreateRequest{
		Path:      repoDir,
		Branch:    schemas.NewSBranch("file-prompt-session"),
		BackendID: conf.BackendLocal,
		AgentConfig: &schemas.SessionAgentConfig{
			Message: &messages.Message{
				Role: messages.MessageRoleUser,
				Parts: []messages.MessagePart{
					messages.NewTextPart("inspect "),
					messages.NewFilePart("pkgs/droner/tui/tui.go"),
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}
	projection := waitForProjection(t, projectionQueries, "file-prompt-session")
	if projection.AgentConfig == "" {
		t.Fatal("expected agent config to be stored")
	}
	var stored schemas.SessionAgentConfig
	if err := json.Unmarshal([]byte(projection.AgentConfig), &stored); err != nil {
		t.Fatalf("json.Unmarshal stored agent config: %v", err)
	}
	if stored.Message == nil || len(stored.Message.Parts) != 2 {
		t.Fatalf("stored message parts = %#v", stored.Message)
	}
	if stored.Message.Parts[1].Type != messages.PartTypeFile || stored.Message.Parts[1].File == nil || stored.Message.Parts[1].File.Source == nil || stored.Message.Parts[1].File.Source.Path != "pkgs/droner/tui/tui.go" {
		t.Fatalf("stored file part = %#v", stored.Message.Parts[1])
	}
	if stored.Message.Parts[1].File.Source.Text == nil || stored.Message.Parts[1].File.Source.Text.Value != "" {
		t.Fatalf("expected stored file source text payload, got %#v", stored.Message.Parts[1].File.Source.Text)
	}
	if stored.Message.Parts[1].File.URL != nil {
		t.Fatalf("expected stored file url to be nil, got %#v", stored.Message.Parts[1].File.URL)
	}
}

func TestHandlerCreateSessionPersistsInlineImagePrompt(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	payload, err := json.Marshal(schemas.SessionCreateRequest{
		Path:      repoDir,
		Branch:    schemas.NewSBranch("inline-image-session"),
		BackendID: conf.BackendLocal,
		AgentConfig: &schemas.SessionAgentConfig{
			Message: &messages.Message{
				Role: messages.MessageRoleUser,
				Parts: []messages.MessagePart{
					messages.NewTextPart("inspect this"),
					messages.NewDataURLFilePart("image/png", "pasted-image-1.png", "data:image/png;base64,ZmFrZQ=="),
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}
	projection := waitForProjection(t, projectionQueries, "inline-image-session")
	if projection.AgentConfig == "" {
		t.Fatal("expected agent config to be stored")
	}
	var stored schemas.SessionAgentConfig
	if err := json.Unmarshal([]byte(projection.AgentConfig), &stored); err != nil {
		t.Fatalf("json.Unmarshal stored agent config: %v", err)
	}
	if stored.Message == nil || len(stored.Message.Parts) != 2 {
		t.Fatalf("stored message parts = %#v", stored.Message)
	}
	imagePart := stored.Message.Parts[1]
	if imagePart.Type != messages.PartTypeFile || imagePart.File == nil || imagePart.File.URL == nil {
		t.Fatalf("stored image part = %#v", imagePart)
	}
	if *imagePart.File.URL != "data:image/png;base64,ZmFrZQ==" {
		t.Fatalf("stored image url = %q, want inline data url", *imagePart.File.URL)
	}
	if imagePart.File.Mime != "image/png" || imagePart.File.Filename != "pasted-image-1.png" {
		t.Fatalf("stored image metadata = %#v", imagePart.File)
	}
	if imagePart.File.Source != nil {
		t.Fatalf("expected stored inline image source to be nil, got %#v", imagePart.File.Source)
	}
}

func TestHandlerCreateSessionConflictsForBlockedRepoBranch(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)
	now := time.Now().UTC()
	if err := projectionQueries.UpsertSessionProjection(context.Background(), db.UpsertSessionProjectionParams{
		StreamID:       "blocked-stream",
		Harness:        conf.HarnessOpenCode.String(),
		Branch:         sql.NullString{String: "blocked-branch", Valid: true},
		BackendID:      conf.BackendLocal.String(),
		RepoPath:       repoDir,
		WorktreePath:   sql.NullString{String: filepath.Join(filepath.Dir(repoDir), "worktrees", "repo..blocked-branch"), Valid: true},
		RemoteUrl:      "",
		AgentConfig:    "",
		LifecycleState: string(sessions.LifecycleStateEnvironmentProvisioningStarted),
		PublicState:    string(sessions.PublicStateCompleting),
		LastError:      "",
		CreatedAt:      now,
		UpdatedAt:      now,
	}); err != nil {
		t.Fatalf("UpsertSessionProjection: %v", err)
	}

	payload, err := json.Marshal(schemas.SessionCreateRequest{Path: repoDir, Branch: schemas.NewSBranch("blocked-branch"), BackendID: conf.BackendLocal})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()

	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusConflict, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "status=completing") {
		t.Fatalf("expected conflict body to mention blocking status, body=%s", rec.Body.String())
	}
}

func TestHandlerCreateSessionAllowsCompletedRepoBranchReuse(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)
	now := time.Now().UTC()
	if err := projectionQueries.UpsertSessionProjection(context.Background(), db.UpsertSessionProjectionParams{
		StreamID:       "completed-stream",
		Harness:        conf.HarnessOpenCode.String(),
		Branch:         sql.NullString{String: "completed-branch", Valid: true},
		BackendID:      conf.BackendLocal.String(),
		RepoPath:       repoDir,
		WorktreePath:   sql.NullString{String: filepath.Join(filepath.Dir(repoDir), "worktrees", "repo..completed-branch"), Valid: true},
		RemoteUrl:      "",
		AgentConfig:    "",
		LifecycleState: string(sessions.LifecycleStateCompletionSuccess),
		PublicState:    string(sessions.PublicStateCompleted),
		LastError:      "",
		CreatedAt:      now,
		UpdatedAt:      now,
	}); err != nil {
		t.Fatalf("UpsertSessionProjection: %v", err)
	}

	payload, err := json.Marshal(schemas.SessionCreateRequest{Path: repoDir, Branch: schemas.NewSBranch("completed-branch"), BackendID: conf.BackendLocal})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()

	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}
}

func TestHandlerCreateSessionUsesUnifiedDronerDB(t *testing.T) {
	server, projectionQueries, repoDir, dataDir := newEventSourcedCreateSessionTestServer(t)

	payload, err := json.Marshal(schemas.SessionCreateRequest{
		Path:      repoDir,
		Branch:    schemas.NewSBranch("evented-session"),
		BackendID: conf.BackendLocal,
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCreateSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}
	var response schemas.SessionCreateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal response: %v", err)
	}
	if response.TaskID == "" {
		t.Fatal("expected event task id")
	}
	if response.Branch != nil {
		t.Fatalf("response branch = %#v, want nil until enrichment finishes", response.Branch)
	}
	if response.WorktreePath != nil {
		t.Fatalf("response worktree = %#v, want nil until enrichment finishes", response.WorktreePath)
	}
	if response.Harness != conf.HarnessOpenCode {
		t.Fatalf("response harness = %q, want %q", response.Harness, conf.HarnessOpenCode)
	}
	projection := waitForProjection(t, projectionQueries, "evented-session")
	if projection.Harness != conf.HarnessOpenCode.String() {
		t.Fatalf("projection harness = %q, want %q", projection.Harness, conf.HarnessOpenCode)
	}
	if !projection.Branch.Valid || projection.Branch.String != "evented-session" {
		t.Fatalf("projection branch = %#v, want evented-session", projection.Branch)
	}

	projectionConn, err := sql.Open("sqlite", db.DBPath(dataDir))
	if err != nil {
		t.Fatalf("sql.Open droner.db: %v", err)
	}
	defer projectionConn.Close()

	var sessionsTableCount int
	err = projectionConn.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&sessionsTableCount)
	if err != nil {
		t.Fatalf("count sessions table: %v", err)
	}
	if sessionsTableCount != 0 {
		t.Fatalf("sessions table count = %d, want 0", sessionsTableCount)
	}
	waitForSessionState(t, server, "evented-session", sessions.PublicStateActiveIdle)
}

func TestHandlerCreateSessionAcceptsSlashBranch(t *testing.T) {
	server, projectionQueries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "feature/foo")
	projection := waitForProjection(t, projectionQueries, "feature/foo")
	if !projection.Branch.Valid || projection.Branch.String != "feature/foo" {
		t.Fatalf("projection branch = %#v, want feature/foo", projection.Branch)
	}
	if !projection.TmuxSessionName.Valid || strings.Contains(projection.TmuxSessionName.String, "/") {
		t.Fatalf("tmux session name = %#v, want valid name without slash", projection.TmuxSessionName)
	}
	if !projection.WorktreePath.Valid || strings.Contains(filepath.Base(projection.WorktreePath.String), "/") {
		t.Fatalf("worktree path = %#v, want valid leaf without slash", projection.WorktreePath)
	}
}

func TestHandlerCompleteSessionEventSourcedPathCompletesSession(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "complete-me")
	ref := waitForSessionState(t, server, "complete-me", sessions.PublicStateActiveIdle)

	payload, err := json.Marshal(schemas.SessionCompleteRequest{Branch: schemas.NewSBranch("complete-me")})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions/complete", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCompleteSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	var response schemas.TaskResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal task response: %v", err)
	}
	if response.TaskID == "" || !strings.HasPrefix(response.TaskID, "session-complete:") {
		t.Fatalf("task id = %q, want session-complete prefix", response.TaskID)
	}
	if response.Type != "session_complete" {
		t.Fatalf("task type = %q, want session_complete", response.Type)
	}
	if response.Status != schemas.TaskStatusPending {
		t.Fatalf("task status = %q, want %q", response.Status, schemas.TaskStatusPending)
	}
	if response.Result == nil || response.Result.Branch != "complete-me" || response.Result.WorktreePath != ref.WorktreePath {
		t.Fatalf("unexpected task result: %#v", response.Result)
	}

	waitForSessionState(t, server, "complete-me", "completed")
}

func TestHandlerListSessionsWithoutStatusFilterIncludesCompleted(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "completed-visible")
	waitForSessionState(t, server, "completed-visible", sessions.PublicStateActiveIdle)

	payload, err := json.Marshal(schemas.SessionCompleteRequest{Branch: schemas.NewSBranch("completed-visible")})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions/complete", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCompleteSession(server.Base.Logger, rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("complete status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	completed := waitForSessionState(t, server, "completed-visible", "completed")

	response := listSessions(t, server, "/sessions?limit=10")
	if len(response.Sessions) != 1 {
		t.Fatalf("listed %d sessions, want 1", len(response.Sessions))
	}
	if got := response.Sessions[0].ID; got != completed.StreamID {
		t.Fatalf("listed id = %q, want %q", got, completed.StreamID)
	}
	if got := response.Sessions[0].State; got != "completed" {
		t.Fatalf("listed state = %q, want completed", got)
	}
	if got, want := response.Sessions[0].TmuxSession, "repo#completed-visible"; got != want {
		t.Fatalf("listed tmuxSession = %q, want %q", got, want)
	}
}

func TestHandlerDeleteSessionEventSourcedPathDeletesSession(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "delete-me")
	ref := waitForSessionState(t, server, "delete-me", sessions.PublicStateActiveIdle)

	payload, err := json.Marshal(schemas.SessionDeleteRequest{Branch: schemas.NewSBranch("delete-me")})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodDelete, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerDeleteSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	var response schemas.TaskResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal task response: %v", err)
	}
	if response.TaskID == "" || !strings.HasPrefix(response.TaskID, "session-delete:") {
		t.Fatalf("task id = %q, want session-delete prefix", response.TaskID)
	}
	if response.Type != "session_delete" {
		t.Fatalf("task type = %q, want session_delete", response.Type)
	}
	if response.Status != schemas.TaskStatusPending {
		t.Fatalf("task status = %q, want %q", response.Status, schemas.TaskStatusPending)
	}
	if response.Result == nil || response.Result.Branch != "delete-me" || ref.WorktreePath == "" {
		t.Fatalf("unexpected delete task result: %#v", response.Result)
	}

	waitForSessionState(t, server, "delete-me", "deleted")
}

func TestHandlerNukeSessionsEventSourcedPathDeletesActiveSessions(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "nuke-a")
	createEventSourcedSession(t, server, repoDir, "nuke-b")
	waitForSessionState(t, server, "nuke-a", sessions.PublicStateActiveIdle)
	waitForSessionState(t, server, "nuke-b", sessions.PublicStateActiveIdle)

	req := httptest.NewRequest(http.MethodPost, "/sessions/nuke", bytes.NewReader([]byte("{}")))
	rec := httptest.NewRecorder()
	server.HandlerNukeSessions(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	var response schemas.TaskResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal nuke response: %v", err)
	}
	if response.Type != "session_nuke" {
		t.Fatalf("task type = %q, want session_nuke", response.Type)
	}
	if response.Status != schemas.TaskStatusSucceeded {
		t.Fatalf("task status = %q, want %q", response.Status, schemas.TaskStatusSucceeded)
	}

	waitForSessionState(t, server, "nuke-a", "deleted")
	waitForSessionState(t, server, "nuke-b", "deleted")

	listReq := httptest.NewRequest(http.MethodGet, "/sessions?status=queued&status=active.idle", nil)
	listRec := httptest.NewRecorder()
	server.HandlerListSessions(server.Base.Logger, listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list status = %d, want 200; body=%s", listRec.Code, listRec.Body.String())
	}
	var listResponse schemas.SessionListResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResponse); err != nil {
		t.Fatalf("json.Unmarshal list response: %v", err)
	}
	if len(listResponse.Sessions) != 0 {
		t.Fatalf("expected no queued or active sessions after nuke, got %#v", listResponse.Sessions)
	}
}

func TestHandlerResetSessionResetsStreamToSelectedEvent(t *testing.T) {
	server, queries, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	created := createEventSourcedSession(t, server, repoDir, "reset-me")
	waitForSessionState(t, server, "reset-me", sessions.PublicStateActiveIdle)

	log, err := server.Base.EventLogs.Sessions()
	if err != nil {
		t.Fatalf("Sessions log: %v", err)
	}

	before, err := log.LoadStream(context.Background(), eventlog.StreamID(created.ID), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream before reset: %v", err)
	}
	if len(before) < 2 {
		t.Fatalf("stream length = %d, want at least 2", len(before))
	}

	payload, err := json.Marshal(schemas.SessionResetRequest{StreamID: created.ID, EventID: string(before[0].ID)})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions/reset", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerResetSession(server.Base.Logger, rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	var response schemas.TaskResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal reset response: %v", err)
	}
	if response.TaskID == "" || !strings.HasPrefix(response.TaskID, "session-reset:") {
		t.Fatalf("task id = %q, want session-reset prefix", response.TaskID)
	}
	if response.Type != "session_reset" {
		t.Fatalf("task type = %q, want session_reset", response.Type)
	}

	waitForSessionState(t, server, "reset-me", sessions.PublicStateActiveIdle)
	projection := waitForProjection(t, queries, "reset-me")
	if got, want := projection.StreamID, created.ID; got != want {
		t.Fatalf("projection stream = %q, want %q", got, want)
	}

	after, err := log.LoadStream(context.Background(), eventlog.StreamID(created.ID), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream after reset: %v", err)
	}
	if len(after) != len(before) {
		t.Fatalf("stream length after reset = %d, want %d", len(after), len(before))
	}
	if got, want := after[0].Type, before[0].Type; got != want {
		t.Fatalf("first event type after reset = %q, want %q", got, want)
	}
	if after[0].ID == before[0].ID {
		t.Fatalf("first event id was not regenerated: %q", after[0].ID)
	}
	if got, want := after[0].StreamVersion, int64(1); got != want {
		t.Fatalf("first event version after reset = %d, want %d", got, want)
	}
	for _, evt := range after {
		if evt.ID == before[len(before)-1].ID {
			t.Fatalf("found deleted tail event id %q after reset", evt.ID)
		}
	}
}

func TestHandlerListSessionsSupportsCursorDirections(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	branches := []string{"cursor-a", "cursor-b", "cursor-c", "cursor-d"}
	for _, branch := range branches {
		createEventSourcedSession(t, server, repoDir, branch)
		waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)
		time.Sleep(2 * time.Millisecond)
	}

	fullResponse := listSessions(t, server, "/sessions?limit=10")
	if len(fullResponse.Sessions) != len(branches) {
		t.Fatalf("listed %d sessions, want %d", len(fullResponse.Sessions), len(branches))
	}

	anchorBefore := fullResponse.Sessions[2]
	beforeResponse := listSessions(t, server, "/sessions?limit=1&cursor="+anchorBefore.ID+"&direction=before")
	if len(beforeResponse.Sessions) != 1 {
		t.Fatalf("before listed %d sessions, want 1", len(beforeResponse.Sessions))
	}
	if got, want := beforeResponse.Sessions[0].ID, fullResponse.Sessions[1].ID; got != want {
		t.Fatalf("before id = %q, want %q", got, want)
	}

	anchorAfter := fullResponse.Sessions[1]
	afterResponse := listSessions(t, server, "/sessions?limit=1&cursor="+anchorAfter.ID+"&direction=after")
	if len(afterResponse.Sessions) != 1 {
		t.Fatalf("after listed %d sessions, want 1", len(afterResponse.Sessions))
	}
	if got, want := afterResponse.Sessions[0].ID, fullResponse.Sessions[2].ID; got != want {
		t.Fatalf("after id = %q, want %q", got, want)
	}

	defaultResponse := listSessions(t, server, "/sessions?limit=1&cursor="+anchorAfter.ID)
	if len(defaultResponse.Sessions) != 1 {
		t.Fatalf("default listed %d sessions, want 1", len(defaultResponse.Sessions))
	}
	if got, want := defaultResponse.Sessions[0].ID, fullResponse.Sessions[2].ID; got != want {
		t.Fatalf("default direction id = %q, want %q", got, want)
	}
}

func TestHandlerSessionNavigationWithoutParamsReturnsFirstRunningSession(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	branches := []string{"nav-a", "nav-b", "nav-c"}
	for _, branch := range branches {
		createEventSourcedSession(t, server, repoDir, branch)
		waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)
		time.Sleep(2 * time.Millisecond)
	}

	expected := listSessions(t, server, "/sessions?status=active.idle&limit=1")
	if len(expected.Sessions) != 1 {
		t.Fatalf("expected list returned %d sessions, want 1", len(expected.Sessions))
	}

	nextResponse := navigateSession(t, server, "/_session/next")
	if got, want := len(nextResponse.Sessions), 1; got != want {
		t.Fatalf("next listed %d sessions, want %d", got, want)
	}
	if got, want := nextResponse.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("next id = %q, want %q", got, want)
	}

	prevResponse := navigateSession(t, server, "/_session/prev")
	if got, want := len(prevResponse.Sessions), 1; got != want {
		t.Fatalf("prev listed %d sessions, want %d", got, want)
	}
	if got, want := prevResponse.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("prev id = %q, want %q", got, want)
	}
}

func TestHandlerSessionNavigationByIDMatchesSessionListing(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	branches := []string{"nav-id-a", "nav-id-b", "nav-id-c", "nav-id-d"}
	for _, branch := range branches {
		createEventSourcedSession(t, server, repoDir, branch)
		waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)
		time.Sleep(2 * time.Millisecond)
	}

	fullResponse := listSessions(t, server, "/sessions?status=active.idle&limit=10")
	anchorID := fullResponse.Sessions[1].ID

	nextResponse := navigateSession(t, server, "/_session/next?id="+anchorID)
	expectedNext := listSessions(t, server, "/sessions?status=active.idle&limit=1&cursor="+anchorID+"&direction=after")
	if got, want := nextResponse, expectedNext; len(got.Sessions) != len(want.Sessions) || got.Sessions[0].ID != want.Sessions[0].ID {
		t.Fatalf("next response = %#v, want %#v", got, want)
	}

	prevResponse := navigateSession(t, server, "/_session/prev?id="+anchorID)
	expectedPrev := listSessions(t, server, "/sessions?status=active.idle&limit=1&cursor="+anchorID+"&direction=before")
	if got, want := prevResponse, expectedPrev; len(got.Sessions) != len(want.Sessions) || got.Sessions[0].ID != want.Sessions[0].ID {
		t.Fatalf("prev response = %#v, want %#v", got, want)
	}
}

func TestHandlerSessionNavigationIDTakesPrecedenceOverTmuxSession(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	branches := []string{"nav-priority-a", "nav-priority-b", "nav-priority-c"}
	for _, branch := range branches {
		createEventSourcedSession(t, server, repoDir, branch)
		waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)
		time.Sleep(2 * time.Millisecond)
	}

	fullResponse := listSessions(t, server, "/sessions?status=active.idle&limit=10")
	anchorID := fullResponse.Sessions[0].ID

	response := navigateSession(t, server, "/_session/next?id="+anchorID+"&tmuxsession=workspace#nav-priority-c")
	expected := listSessions(t, server, "/sessions?status=active.idle&limit=1&cursor="+anchorID+"&direction=after")
	if got, want := response, expected; len(got.Sessions) != len(want.Sessions) || got.Sessions[0].ID != want.Sessions[0].ID {
		t.Fatalf("response = %#v, want %#v", got, want)
	}
}

func TestHandlerSessionNavigationByTmuxSessionResolvesCompletedSessionID(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "branch-nav-a")
	createEventSourcedSession(t, server, repoDir, "branch-nav-b")
	createEventSourcedSession(t, server, repoDir, "branch-nav-c")
	waitForSessionState(t, server, "branch-nav-a", sessions.PublicStateActiveIdle)
	completedRef := waitForSessionState(t, server, "branch-nav-b", sessions.PublicStateActiveIdle)
	waitForSessionState(t, server, "branch-nav-c", sessions.PublicStateActiveIdle)
	time.Sleep(2 * time.Millisecond)

	completeSession(t, server, "branch-nav-b")
	completedRef = waitForSessionState(t, server, "branch-nav-b", "completed")

	completedSession := listSessions(t, server, "/sessions?status=completed&limit=10").Sessions[0]
	response := navigateSession(t, server, "/_session/next?tmuxsession="+url.QueryEscape(completedSession.TmuxSession))
	expected := listSessions(t, server, "/sessions?status=active.idle&limit=1&cursor="+completedRef.StreamID+"&direction=after")
	if len(expected.Sessions) == 0 {
		t.Fatalf("expected navigation target for completed branch")
	}
	if got, want := response.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("response id = %q, want %q", got, want)
	}
}

func TestHandlerSessionNavigationWrapsAtEdgesWhenCursorPresent(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	branches := []string{"nav-wrap-a", "nav-wrap-b", "nav-wrap-c"}
	for _, branch := range branches {
		createEventSourcedSession(t, server, repoDir, branch)
		waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)
		time.Sleep(2 * time.Millisecond)
	}

	fullResponse := listSessions(t, server, "/sessions?status=active.idle&limit=10")
	if got, want := len(fullResponse.Sessions), len(branches); got != want {
		t.Fatalf("listed %d sessions, want %d", got, want)
	}

	newestID := fullResponse.Sessions[0].ID
	oldestID := fullResponse.Sessions[len(fullResponse.Sessions)-1].ID

	response := navigateSession(t, server, "/_session/next?id="+oldestID)
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("next listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, newestID; got != want {
		t.Fatalf("next wrapped id = %q, want %q", got, want)
	}

	response = navigateSession(t, server, "/_session/prev?id="+newestID)
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("prev listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, oldestID; got != want {
		t.Fatalf("prev wrapped id = %q, want %q", got, want)
	}
}

func TestHandlerSessionNavigationSingleSessionWrapsToSelf(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "nav-single")
	ref := waitForSessionState(t, server, "nav-single", sessions.PublicStateActiveIdle)

	response := navigateSession(t, server, "/_session/next?id="+ref.StreamID)
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("next listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, ref.StreamID; got != want {
		t.Fatalf("next wrapped id = %q, want %q", got, want)
	}

	response = navigateSession(t, server, "/_session/prev?id="+ref.StreamID)
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("prev listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, ref.StreamID; got != want {
		t.Fatalf("prev wrapped id = %q, want %q", got, want)
	}
}

func TestHandlerSessionNavigationUnknownTmuxSessionFallsBackToNewest(t *testing.T) {
	server, _, repoDir, _ := newEventSourcedCreateSessionTestServer(t)

	createEventSourcedSession(t, server, repoDir, "nav-empty")
	waitForSessionState(t, server, "nav-empty", sessions.PublicStateActiveIdle)

	expected := listSessions(t, server, "/sessions?status=active.idle&limit=1")
	if len(expected.Sessions) != 1 {
		t.Fatalf("expected list returned %d sessions, want 1", len(expected.Sessions))
	}

	response := navigateSession(t, server, "/_session/next?tmuxsession=workspace#does-not-exist")
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("unknown tmuxsession listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("unknown tmuxsession id = %q, want %q", got, want)
	}

	response = navigateSession(t, server, "/_session/next?tmuxsession=workspace#")
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("empty tmuxsession branch listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("empty tmuxsession branch id = %q, want %q", got, want)
	}

	response = navigateSession(t, server, "/_session/next?tmuxsession=workspace")
	if got, want := len(response.Sessions), 1; got != want {
		t.Fatalf("tmuxsession without delimiter listed %d sessions, want %d", got, want)
	}
	if got, want := response.Sessions[0].ID, expected.Sessions[0].ID; got != want {
		t.Fatalf("tmuxsession without delimiter id = %q, want %q", got, want)
	}
}

func TestHandlerListSessionsRejectsInvalidDirection(t *testing.T) {
	server, _, _, _ := newEventSourcedCreateSessionTestServer(t)

	req := httptest.NewRequest(http.MethodGet, "/sessions?direction=sideways", nil)
	rec := httptest.NewRecorder()

	server.HandlerListSessions(server.Base.Logger, rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
}

func TestHandlerAgentStateUpdatesPiSession(t *testing.T) {
	server, _, _, _ := newEventSourcedCreateSessionTestServer(t)
	const (
		streamID = "server-pi-agent-state"
		branch   = "server-pi-agent-state-branch"
	)
	if _, err := server.events.CreateSession(context.Background(), sessionevents.CreateSessionInput{
		StreamID:        streamID,
		Harness:         conf.HarnessPi,
		RequestedBranch: branch,
		BackendID:       conf.BackendLocal,
		RepoPath:        "/tmp/repo",
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	waitForSessionState(t, server, branch, sessions.PublicStateActiveIdle)

	payload := []byte(`{"version":1,"streamId":"server-pi-agent-state","harness":"pi","state":"busy"}`)
	req := httptest.NewRequest(http.MethodPost, "/_session/agent-state", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.Router().ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}
	waitForSessionState(t, server, branch, sessions.PublicStateActiveBusy)
}

func createEventSourcedSession(t *testing.T, server *Server, repoDir, branch string) schemas.SessionCreateResponse {
	t.Helper()

	payload, err := json.Marshal(schemas.SessionCreateRequest{
		Path:      repoDir,
		Branch:    schemas.NewSBranch(branch),
		BackendID: conf.BackendLocal,
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCreateSession(server.Base.Logger, rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("create status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}

	var response schemas.SessionCreateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal create response: %v", err)
	}
	return response
}

func listSessions(t *testing.T, server *Server, target string) schemas.SessionListResponse {
	t.Helper()

	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	server.HandlerListSessions(server.Base.Logger, rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	var response schemas.SessionListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal list response: %v", err)
	}
	return response
}

func navigateSession(t *testing.T, server *Server, target string) schemas.SessionListResponse {
	t.Helper()

	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	server.Router().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("navigate status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	var response schemas.SessionListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("json.Unmarshal navigate response: %v", err)
	}
	return response
}

func completeSession(t *testing.T, server *Server, branch string) {
	t.Helper()

	payload, err := json.Marshal(schemas.SessionCompleteRequest{Branch: schemas.NewSBranch(branch)})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/sessions/complete", bytesReader(payload))
	rec := httptest.NewRecorder()
	server.HandlerCompleteSession(server.Base.Logger, rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("complete status = %d, want %d; body=%s", rec.Code, http.StatusAccepted, rec.Body.String())
	}
}

func waitForSessionState(t *testing.T, server *Server, branch string, wantState sessions.PublicState) sessions.State {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ref, err := server.events.LookupSessionByBranch(context.Background(), branch)
		if err == nil && ref.PublicState == wantState {
			return ref
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("LookupSessionByBranch(%q): %v", branch, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for session %q state %q", branch, wantState)
	return sessions.State{}
}

func waitForProjection(t *testing.T, queries *db.Queries, branch string) db.SessionProjection {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		projection, err := queries.GetCurrentSessionProjectionByBranch(context.Background(), sql.NullString{String: branch, Valid: true})
		if err == nil {
			return projection
		}
		if !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("GetCurrentSessionProjectionByBranch(%q): %v", branch, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for projection %q", branch)
	return db.SessionProjection{}
}

func bytesReader(payload []byte) *io.SectionReader {
	return io.NewSectionReader(bytes.NewReader(payload), 0, int64(len(payload)))
}
