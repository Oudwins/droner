package pullrequestevents

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	coredb "github.com/Oudwins/droner/pkgs/droner/dronerd/db"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventlogs"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/eventtypes"
	"github.com/Oudwins/droner/pkgs/droner/dronerd/internals/remote"
	"github.com/Oudwins/droner/pkgs/droner/internals/eventlog"
)

func TestIngestObservedWritesInitialSnapshotAndEvents(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	observedAt := time.Date(2026, time.April, 22, 12, 0, 0, 0, time.UTC)
	snapshot := testSnapshot("pending")

	if err := system.ingestObserved(ctx, "session-1", snapshot, observedAt); err != nil {
		t.Fatalf("ingestObserved: %v", err)
	}

	stored, found, err := system.snapshots.Load(ctx, "github:owner/repo#42")
	if err != nil {
		t.Fatalf("Load snapshot: %v", err)
	}
	if !found || stored.Number != 42 || stored.HeadRef != "feature" || stored.HeadSHA != "abc" {
		t.Fatalf("unexpected snapshot: %#v", stored)
	}

	prEvents, err := system.prLog.LoadStream(ctx, eventlog.StreamID("github:owner/repo#42"), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream pr: %v", err)
	}
	if len(prEvents) != 1 || prEvents[0].Type != eventtypes.PRObserved {
		t.Fatalf("unexpected PR events: %#v", prEvents)
	}

	sessionEvents, err := system.sessionLog.LoadStream(ctx, eventlog.StreamID("session-1"), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream session: %v", err)
	}
	want := []eventlog.EventType{eventtypes.SessionPRLinked, eventtypes.SessionPRStateChanged, eventtypes.SessionPRCIStateChanged, eventtypes.SessionPRUpdated}
	if len(sessionEvents) != len(want) {
		t.Fatalf("expected %d session events, got %d", len(want), len(sessionEvents))
	}
	for i, eventType := range want {
		if sessionEvents[i].Type != eventType {
			t.Fatalf("event %d = %s, want %s", i, sessionEvents[i].Type, eventType)
		}
	}
}

func TestIngestObservedSkipsUnchangedSnapshot(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	snapshot := testSnapshot("passing")

	if err := system.ingestObserved(ctx, "session-1", snapshot, time.Now().UTC()); err != nil {
		t.Fatalf("first ingestObserved: %v", err)
	}
	if err := system.ingestObserved(ctx, "session-1", snapshot, time.Now().UTC()); err != nil {
		t.Fatalf("second ingestObserved: %v", err)
	}

	prEvents, err := system.prLog.LoadStream(ctx, eventlog.StreamID("github:owner/repo#42"), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream pr: %v", err)
	}
	if len(prEvents) != 1 {
		t.Fatalf("expected one PR event, got %d", len(prEvents))
	}
}

func TestPRUpdatesReferencePersistedSnapshot(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	snapshot := testSnapshot("pending")
	snapshot.BaseSHA = "base1"
	observe := func() {
		t.Helper()
		if err := system.ingestObserved(ctx, "session-1", snapshot, time.Now()); err != nil {
			t.Fatal(err)
		}
		stored, found, err := system.snapshots.Load(ctx, "github:owner/repo#42")
		if err != nil || !found || !reflect.DeepEqual(stored, snapshot) {
			t.Fatalf("snapshot: %+v, found=%v, err=%v", stored, found, err)
		}
	}
	observe() // Unknown mergeability must not be treated as conflicts.
	snapshot.MergeableState = "dirty"
	observe()
	snapshot.CI.State = "passing"
	observe()
	snapshot.BaseSHA = "base2"
	observe()
	snapshot.State = "closed"
	observe()
	events, err := system.sessionLog.LoadStream(ctx, "session-1", eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatal(err)
	}
	updates := 0
	for _, evt := range events {
		if evt.Type != eventtypes.SessionPRUpdated {
			continue
		}
		var payload map[string]json.RawMessage
		if err := json.Unmarshal(evt.Payload, &payload); err != nil {
			t.Fatal(err)
		}
		if len(payload) != 2 || string(payload["prStreamId"]) != `"github:owner/repo#42"` || payload["observedAt"] == nil {
			t.Fatalf("update should contain only the PR reference and observation time: %s", evt.Payload)
		}
		updates++
	}
	if updates != 5 {
		t.Fatalf("updates=%d, want 5", updates)
	}
}

func TestPRSnapshotPreservesNullableMergeability(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	for _, value := range []string{"null", "false", "true"} {
		snapshot := testSnapshot("passing")
		if err := json.Unmarshal([]byte(value), &snapshot.Mergeable); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 2; i++ {
			// Reallocate the pointer to check that identical values don't emit updates.
			var mergeable *bool
			if err := json.Unmarshal([]byte(value), &mergeable); err != nil {
				t.Fatal(err)
			}
			snapshot.Mergeable = mergeable
			if err := system.ingestObserved(ctx, "session-1", snapshot, time.Now()); err != nil {
				t.Fatal(err)
			}
		}
		stored, found, err := system.snapshots.Load(ctx, "github:owner/repo#42")
		if err != nil || !found {
			t.Fatalf("load PR: found=%v, err=%v", found, err)
		}
		data, err := json.Marshal(stored)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil {
			t.Fatal(err)
		}
		if string(fields["mergeable"]) != value {
			t.Fatalf("mergeable=%s, want %s", fields["mergeable"], value)
		}
	}
	events, err := system.sessionLog.LoadStream(ctx, "session-1", eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatal(err)
	}
	updates := 0
	for _, evt := range events {
		if evt.Type == eventtypes.SessionPRUpdated {
			updates++
		}
	}
	if updates != 3 {
		t.Fatalf("updates=%d, want 3", updates)
	}
}

func TestExistingPRSnapshotLinksNewSession(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	snapshot := testSnapshot("passing")
	for _, sessionID := range []string{"session-1", "session-2", "session-2"} {
		if err := system.ingestObserved(ctx, sessionID, snapshot, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	events, err := system.sessionLog.LoadStream(ctx, "session-2", eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 4 || events[0].Type != eventtypes.SessionPRLinked || events[3].Type != eventtypes.SessionPRUpdated {
		t.Fatalf("unexpected events for second session: %+v", events)
	}
	var link sessionPRLinkedPayload
	if err := json.Unmarshal(events[0].Payload, &link); err != nil {
		t.Fatal(err)
	}
	if link.PRStreamID != "github:owner/repo#42" {
		t.Fatalf("link=%+v", link)
	}
	prEvents, err := system.prLog.LoadStream(ctx, "github:owner/repo#42", eventlog.LoadStreamOptions{})
	if err != nil || len(prEvents) != 1 {
		t.Fatalf("PR events=%d, err=%v", len(prEvents), err)
	}
}

func TestIngestObservedWritesDeltaAndNamedCIEvent(t *testing.T) {
	system := newTestSystem(t)
	ctx := context.Background()
	first := testSnapshot("pending")
	second := testSnapshot("failing")

	if err := system.ingestObserved(ctx, "session-1", first, time.Now().UTC()); err != nil {
		t.Fatalf("first ingestObserved: %v", err)
	}
	if err := system.ingestObserved(ctx, "session-1", second, time.Now().UTC()); err != nil {
		t.Fatalf("second ingestObserved: %v", err)
	}

	prEvents, err := system.prLog.LoadStream(ctx, eventlog.StreamID("github:owner/repo#42"), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream pr: %v", err)
	}
	if len(prEvents) != 2 || prEvents[1].Type != eventtypes.PRObserved {
		t.Fatalf("unexpected PR events: %#v", prEvents)
	}

	sessionEvents, err := system.sessionLog.LoadStream(ctx, eventlog.StreamID("session-1"), eventlog.LoadStreamOptions{})
	if err != nil {
		t.Fatalf("LoadStream session: %v", err)
	}
	if sessionEvents[len(sessionEvents)-2].Type != eventtypes.SessionPRCIStateChanged || sessionEvents[len(sessionEvents)-1].Type != eventtypes.SessionPRUpdated {
		t.Fatalf("expected CI summary followed by PR update: %+v", sessionEvents)
	}
}

func newTestSystem(t *testing.T) *System {
	t.Helper()
	dataDir := t.TempDir()
	conn, err := coredb.OpenSQLiteDB(coredb.DBPath(dataDir))
	if err != nil {
		t.Fatalf("OpenSQLiteDB: %v", err)
	}
	logs, err := eventlogs.Open(dataDir)
	if err != nil {
		_ = conn.Close()
		t.Fatalf("eventlogs.Open: %v", err)
	}
	prLog, err := logs.PullRequests()
	if err != nil {
		_ = logs.Close()
		_ = conn.Close()
		t.Fatalf("PullRequests log: %v", err)
	}
	sessionLog, err := logs.Sessions()
	if err != nil {
		_ = logs.Close()
		_ = conn.Close()
		t.Fatalf("Sessions log: %v", err)
	}
	queries := coredb.New(conn)
	system := New(prLog, sessionLog, NewSQLiteSessionLookupStore(queries), NewSQLitePullRequestSnapshotStore(queries), nil)
	t.Cleanup(func() {
		_ = system.Close()
		_ = logs.Close()
		_ = conn.Close()
	})
	return system
}

func testSnapshot(ciState string) remote.PullRequestSnapshot {
	return remote.PullRequestSnapshot{
		Provider:           "github",
		RemoteURL:          "git@github.com:owner/repo.git",
		RepoOwner:          "owner",
		RepoName:           "repo",
		Number:             42,
		State:              "open",
		Title:              "Ship it",
		HTMLURL:            "https://github.com/owner/repo/pull/42",
		HeadRef:            "feature",
		HeadSHA:            "abc",
		BaseRef:            "main",
		RequestedReviewers: []string{"alice"},
		CI:                 remote.CIStatusSummary{State: ciState},
		CreatedAt:          time.Date(2026, time.April, 22, 10, 0, 0, 0, time.UTC),
		UpdatedAt:          time.Date(2026, time.April, 22, 11, 0, 0, 0, time.UTC),
	}
}
