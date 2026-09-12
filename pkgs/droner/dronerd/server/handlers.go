package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/agentevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions/sessionevents"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/repo"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/schemas"
	"github.com/Oudwins/zog/zhttp"
	"github.com/google/uuid"

	z "github.com/Oudwins/zog"
)

func (s *Server) HandlerVersion(_ *slog.Logger, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte(s.Base.Config.Version))
}

func (s *Server) HandlerShutdown(_ *slog.Logger, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	// Trigger shutdown asynchronously; calling http.Server.Shutdown from within
	// a handler can deadlock until the shutdown context times out.
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte("Shutting down"))
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	go func() {
		// Give the response a moment to flush before tearing down the server.
		time.Sleep(100 * time.Millisecond)
		s.Shutdown()
	}()
}

type agentStateRequest struct {
	Version  int               `json:"version"`
	StreamID string            `json:"streamId"`
	Harness  conf.HarnessID    `json:"harness"`
	State    agentevents.State `json:"state"`
}

func (s *Server) HandlerAgentState(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	var request agentStateRequest
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeInvalidJson, "Invalid json", nil), Render.Status(http.StatusBadRequest))
		return
	}
	if request.Version != 1 || strings.TrimSpace(request.StreamID) == "" || request.Harness != conf.HarnessPi || (request.State != agentevents.StateBusy && request.State != agentevents.StateIdle) {
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", nil), Render.Status(http.StatusBadRequest))
		return
	}
	if err := s.events.ReportAgentState(r.Context(), request.StreamID, request.Harness, request.State); err != nil {
		switch {
		case errors.Is(err, sql.ErrNoRows):
			http.Error(w, "session not found", http.StatusNotFound)
		case errors.Is(err, sessionevents.ErrAgentRuntimeNotReady), errors.Is(err, sessionevents.ErrAgentHarnessMismatch):
			http.Error(w, err.Error(), http.StatusConflict)
		default:
			logger.Error("Failed to report agent state", slog.String("error", err.Error()))
			http.Error(w, "failed to report agent state", http.StatusInternalServerError)
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) HandlerCreateSession(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	var request schemas.SessionCreateRequest

	err := json.NewDecoder(r.Body).Decode(&request)
	if err != nil {
		logger.Info("Json decoding failed", slog.String("err", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeInvalidJson, "Invalid json", nil), Render.Status(http.StatusBadRequest))
		return
	}

	errs := schemas.SessionCreateSchema.Validate(&request)
	if errs != nil {
		flattened := z.Issues.FlattenAndCollect(errs)
		logger.Info("Schema validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	logger = logger.With(slog.Any("validated_payload", request))
	requestedBranch := strings.TrimSpace(request.Branch.String())

	if err := repo.CheckRepo(request.Path); err != nil {
		logger.Info("Repo validation failed", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Path is not a git repo", nil), Render.Status(http.StatusBadRequest))
		return
	}
	remoteURL, err := repo.GetRemoteURL(request.Path)
	if err != nil {
		logger.Warn("Failed to resolve repo remote URL; continuing without subscriptions", slog.String("error", err.Error()))
		remoteURL = ""
	}
	_, err = s.Base.BackendStore.Get(request.BackendID)
	if err != nil {
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, fmt.Sprintf("Backend '%s' is not registered", request.BackendID), nil), Render.Status(http.StatusBadRequest))
		return
	}
	if requestedBranch != "" {
		ref, err := s.events.LookupBlockedSessionByRepoAndBranch(r.Context(), request.Path, requestedBranch)
		if err == nil {
			RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, fmt.Sprintf("Session already exists for repo and branch (status=%s)", ref.PublicState), nil), Render.Status(http.StatusConflict))
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			logger.Error("Failed to load existing session conflict", slog.String("error", err.Error()))
			RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to check existing sessions", nil), Render.Status(http.StatusInternalServerError))
			return
		}
	}

	logger = logger.With(slog.Any("request", request))
	logger.Debug("Successful validation")

	sessionID, err := uuid.NewV7()
	if err != nil {
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to generate session id", nil), Render.Status(http.StatusInternalServerError))
		return
	}

	agentConfigValue := sql.NullString{}
	if request.AgentConfig != nil {
		agentConfigBytes, err := json.Marshal(request.AgentConfig)
		if err != nil {
			logger.Error("Failed to serialize agent config", slog.String("error", err.Error()))
			RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, err.Error(), nil), Render.Status(http.StatusInternalServerError))
			return
		}
		agentConfigValue = sql.NullString{String: string(agentConfigBytes), Valid: true}
	}
	result, err := s.events.CreateSession(r.Context(), sessionevents.CreateSessionInput{
		StreamID:        sessionID.String(),
		Harness:         request.Harness,
		RequestedBranch: request.Branch.String(),
		BackendID:       request.BackendID,
		RepoPath:        request.Path,
		RemoteURL:       remoteURL,
		AgentConfigJSON: agentConfigValue.String,
	})
	if err != nil {
		logger.Error("Failed to append session event", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, err.Error(), nil), Render.Status(http.StatusInternalServerError))
		return
	}

	res := schemas.SessionCreateResponse{
		ID:        sessionID.String(),
		Harness:   request.Harness,
		BackendID: request.BackendID,
		TaskID:    result.TaskID,
	}
	RenderJSON(w, r, res, Render.Status(http.StatusAccepted))
}

func (s *Server) HandlerDeleteSession(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	var payload schemas.SessionDeleteRequest
	decodeErr := json.NewDecoder(r.Body).Decode(&payload)
	if decodeErr != nil {
		if errors.Is(decodeErr, io.EOF) {
			errs := schemas.SessionDeleteSchema.Parse(zhttp.Request(r), &payload)
			if errs != nil {
				logger.Error("Schema validation failed")
				payload := JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", z.Issues.Flatten(errs))
				RenderJSON(w, r, payload, Render.Status(http.StatusBadRequest))
				return
			}
		} else {
			logger.Info("Json decoding failed", slog.String("err", decodeErr.Error()))
			RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeInvalidJson, "Invalid json", nil), Render.Status(http.StatusBadRequest))
			return
		}
	}

	errs := schemas.SessionDeleteSchema.Validate(&payload)
	if errs != nil {
		flattened := z.Issues.FlattenAndCollect(errs)
		logger.Info("Schema validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	result, err := s.events.RequestDeletion(r.Context(), payload.Branch.String())
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeNotFound, "Session not found", nil), Render.Status(http.StatusNotFound))
			return
		}
		logger.Error("Failed to append deletion request", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to request session deletion", nil), Render.Status(http.StatusInternalServerError))
		return
	}

	RenderJSON(w, r, schemas.TaskResponse{
		TaskID: result.TaskID,
		Type:   "session_delete",
		Status: schemas.TaskStatusPending,
		Result: &schemas.TaskResult{Branch: payload.Branch.String()},
	}, Render.Status(http.StatusAccepted))
}

func (s *Server) HandlerCompleteSession(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	var payload schemas.SessionCompleteRequest
	decodeErr := json.NewDecoder(r.Body).Decode(&payload)
	if decodeErr != nil {
		logger.Info("Json decoding failed", slog.String("err", decodeErr.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeInvalidJson, "Invalid json", nil), Render.Status(http.StatusBadRequest))
		return
	}

	errs := schemas.SessionCompleteSchema.Validate(&payload)
	if errs != nil {
		flattened := z.Issues.FlattenAndCollect(errs)
		logger.Info("Schema validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	ref, err := s.events.LookupSessionByBranch(r.Context(), payload.Branch.String())
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeNotFound, "Session not found", nil), Render.Status(http.StatusNotFound))
			return
		}
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to load session", nil), Render.Status(http.StatusInternalServerError))
		return
	}

	if !ref.PublicState.IsActive() && ref.PublicState != sessions.PublicStateCompleted && ref.PublicState != sessions.PublicStateDeleted {
		logger.Error("Complete requested for non-active session", slog.String("status", ref.PublicState.String()), slog.String("branch", payload.Branch.String()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, fmt.Sprintf("Session is not active (status=%s)", ref.PublicState), nil), Render.Status(http.StatusConflict))
		return
	}

	result, err := s.events.RequestCompletion(r.Context(), payload.Branch.String())
	if err != nil {
		logger.Error("Failed to append completion request", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to request session completion", nil), Render.Status(http.StatusInternalServerError))
		return
	}

	RenderJSON(w, r, schemas.TaskResponse{
		TaskID: result.TaskID,
		Type:   "session_complete",
		Status: schemas.TaskStatusPending,
		Result: &schemas.TaskResult{Branch: payload.Branch.String(), WorktreePath: ref.WorktreePath},
	}, Render.Status(http.StatusAccepted))
}

func (s *Server) HandlerResetSession(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	var payload schemas.SessionResetRequest
	decodeErr := json.NewDecoder(r.Body).Decode(&payload)
	if decodeErr != nil {
		logger.Info("Json decoding failed", slog.String("err", decodeErr.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeInvalidJson, "Invalid json", nil), Render.Status(http.StatusBadRequest))
		return
	}

	validationErrs := schemas.SessionResetSchema.Validate(&payload)
	if validationErrs != nil {
		flattened := z.Issues.FlattenAndCollect(validationErrs)
		logger.Info("Schema validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Schema validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	result, err := s.events.ResetToEvent(r.Context(), payload.StreamID, payload.EventID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeNotFound, "Session event not found", nil), Render.Status(http.StatusNotFound))
			return
		}
		logger.Error("Failed to reset session to event", slog.String("stream_id", payload.StreamID), slog.String("event_id", payload.EventID), slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to reset session", nil), Render.Status(http.StatusInternalServerError))
		return
	}

	RenderJSON(w, r, schemas.TaskResponse{
		TaskID: result.TaskID,
		Type:   "session_reset",
		Status: schemas.TaskStatusPending,
		Result: &schemas.TaskResult{Requested: payload.EventID},
	}, Render.Status(http.StatusAccepted))
}

func (s *Server) HandlerNukeSessions(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	result, err := s.events.NukeSessions(r.Context())
	if err != nil {
		logger.Error("Failed to request session nuke", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to nuke sessions", nil), Render.Status(http.StatusInternalServerError))
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)

	RenderJSON(w, r, schemas.TaskResponse{
		TaskID:     "",
		Type:       "session_nuke",
		Status:     schemas.TaskStatusSucceeded,
		CreatedAt:  now,
		FinishedAt: now,
		Result:     &schemas.TaskResult{Requested: fmt.Sprintf("%d", result.Requested)},
	}, Render.Status(http.StatusAccepted))
}

func (s *Server) HandlerListSessions(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	// Use zog schema to parse and validate query params.
	var q schemas.SessionListQuery
	if errs := schemas.SessionListQuerySchema.Parse(zhttp.Request(r), &q); errs != nil {
		flattened := z.Issues.FlattenAndCollect(errs)
		logger.Info("Query validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Query validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	// Ensure non-negative limit
	if q.Limit < 0 {
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "limit must be non-negative", nil), Render.Status(http.StatusBadRequest))
		return
	}

	statuses := make([]string, 0, len(q.Status))
	for _, status := range q.Status {
		statuses = append(statuses, string(status))
	}

	items, err := s.events.ListSessionProjections(r.Context(), statuses, q.Limit, q.Cursor, string(q.Direction))
	if err != nil {
		logger.Error("Failed to list session projections", slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to list sessions", nil), Render.Status(http.StatusInternalServerError))
		return
	}
	renderSessionListResponse(w, r, items)
}

func (s *Server) HandlerSessionNext(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	s.handleSessionNavigation(logger, w, r, string(schemas.SessionListDirectionAfter))
}

func (s *Server) HandlerSessionPrev(logger *slog.Logger, w http.ResponseWriter, r *http.Request) {
	s.handleSessionNavigation(logger, w, r, string(schemas.SessionListDirectionBefore))
}

func (s *Server) handleSessionNavigation(logger *slog.Logger, w http.ResponseWriter, r *http.Request, direction string) {
	var q schemas.SessionNavigationQuery
	if errs := schemas.SessionNavigationQuerySchema.Parse(zhttp.Request(r), &q); errs != nil {
		flattened := z.Issues.FlattenAndCollect(errs)
		logger.Info("Query validation failed", slog.Any("errors", flattened))
		RenderJSON(w, r, JsonResponseError(JsonResponseErrorCodeValidationFailed, "Query validation failed", flattened), Render.Status(http.StatusBadRequest))
		return
	}

	cursor := strings.TrimSpace(q.ID)
	if cursor == "" {
		tmuxSessionName := strings.TrimSpace(q.TmuxSession)
		if tmuxSessionName != "" {
			ref, err := s.events.LookupSessionByTmuxSessionName(r.Context(), tmuxSessionName)
			if err != nil {
				if !errors.Is(err, sql.ErrNoRows) {
					logger.Error("Failed to resolve navigation tmux session", slog.String("tmuxSessionName", tmuxSessionName), slog.String("error", err.Error()))
					RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to resolve tmux session", nil), Render.Status(http.StatusInternalServerError))
					return
				}
			} else {
				cursor = ref.StreamID
			}
		}
	}

	items, err := s.events.ListSessionProjections(r.Context(), []string{string(schemas.SessionPublicStateActiveIdle)}, 1, cursor, direction)
	if err != nil {
		logger.Error("Failed to navigate session projections", slog.String("direction", direction), slog.String("error", err.Error()))
		RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to navigate sessions", nil), Render.Status(http.StatusInternalServerError))
		return
	}
	if cursor != "" && len(items) == 0 {
		items, err = s.wrapSessionNavigation(r.Context(), direction)
		if err != nil {
			logger.Error("Failed to wrap session navigation", slog.String("direction", direction), slog.String("error", err.Error()))
			RenderJSON(w, r, JsonResponseError(JsonResponseErroCodeInternal, "Failed to navigate sessions", nil), Render.Status(http.StatusInternalServerError))
			return
		}
	}

	renderSessionListResponse(w, r, items)
}

func (s *Server) wrapSessionNavigation(ctx context.Context, direction string) ([]sessionevents.ListItem, error) {
	statuses := []string{string(schemas.SessionPublicStateActiveIdle)}
	if direction == string(schemas.SessionListDirectionBefore) {
		return s.events.ListOldestSessionProjections(ctx, statuses, 1)
	}
	return s.events.ListSessionProjections(ctx, statuses, 1, "", direction)
}

func renderSessionListResponse(w http.ResponseWriter, r *http.Request, items []sessionevents.ListItem) {
	responseItems := make([]schemas.SessionListItem, 0, len(items))
	for _, item := range items {
		responseItems = append(responseItems, schemas.SessionListItem{
			ID:          item.ID,
			Repo:        item.Repo,
			RemoteURL:   item.RemoteURL,
			TmuxSession: item.TmuxSessionName,
			Branch:      optionalBranch(item.Branch),
			State:       schemas.SessionPublicState(item.State),
		})
	}
	RenderJSON(w, r, schemas.SessionListResponse{Sessions: responseItems})
}

func optionalBranch(value string) *schemas.SBranch {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	branch := schemas.NewSBranch(value)
	return &branch
}
