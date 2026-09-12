package githubmock

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func request(t *testing.T, handler http.Handler, method, path, body string, status int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	if w.Code != status {
		t.Fatalf("%s %s: status %d, want %d: %s", method, path, w.Code, status, w.Body.String())
	}
	return w
}

const fixture = `{
 "owner":"owner","name":"repo","branches":{"feature/hello world":true},
 "pulls":{
   "7":{"number":7,"state":"open","title":"Test","updated_at":"2026-09-12T12:00:00Z","head":{"ref":"feature/hello world","sha":"abc"},"base":{"ref":"main"},"custom":{"retained":true}},
   "8":{"number":8,"state":"closed","head":{"ref":"other","sha":"def"}}
 },
 "reviews":{"7":[{"user":{"login":"alice"},"state":"APPROVED"}]},
 "commits":{"abc":{"status":{"state":"pending","statuses":[]},"checks":{"check_runs":[{"name":"test","status":"completed","conclusion":"success"}]}}}
}`

func TestDiscoveryDoesNotCreateResources(t *testing.T) {
	s := New()
	branch := "feature/hello world"
	request(t, s, "GET", "/api/repos/owner/repo/git/ref/"+url.PathEscape("heads/"+branch), "", 404)
	w := request(t, s, "GET", "/api/repos/owner/repo/pulls?state=all&head="+url.QueryEscape("owner:"+branch), "", 200)
	if w.Body.String() != "[]" {
		t.Fatalf("pulls: %s", w.Body.String())
	}
	if len(s.repositories) != 0 || len(s.targets) != 1 {
		t.Fatalf("resources were created or discovery failed: %#v %#v", s.repositories, s.targets)
	}
	target := s.targets[targetKey{"owner", "repo", branch}]
	if target.RequestCount != 2 || target.FirstSeen.IsZero() || target.LastSeen.Before(target.FirstSeen) {
		t.Fatalf("invalid discovery: %+v", target)
	}
	request(t, s, "GET", "/control/repos/owner/repo", "", 200)
	if len(s.repositories) != 0 {
		t.Fatal("reading an empty repository created state")
	}
}

func TestDocumentsSharedByEndpoints(t *testing.T) {
	s := New()
	request(t, s, "PUT", "/control/repos/owner/repo", fixture, 200)
	request(t, s, "GET", "/api/repos/owner/repo/git/ref/heads%2Ffeature%2Fhello%20world", "", 200)
	list := request(t, s, "GET", "/api/repos/owner/repo/pulls?state=all&head=owner%3Afeature%2Fhello+world", "", 200)
	var pulls []json.RawMessage
	if err := json.Unmarshal(list.Body.Bytes(), &pulls); err != nil || len(pulls) != 1 {
		t.Fatalf("filtered pulls: %s, %v", list.Body.String(), err)
	}
	detail := request(t, s, "GET", "/api/repos/owner/repo/pulls/7", "", 200)
	var compact bytes.Buffer
	if err := json.Compact(&compact, detail.Body.Bytes()); err != nil || !bytes.Equal(compact.Bytes(), pulls[0]) {
		t.Fatalf("list/detail differ: %s / %s", compact.String(), pulls[0])
	}
	if !strings.Contains(detail.Body.String(), `"retained":true`) {
		t.Fatal("unknown JSON fields lost")
	}
	request(t, s, "GET", "/api/repos/owner/repo/pulls/7/reviews", "", 200)
	request(t, s, "GET", "/api/repos/owner/repo/commits/abc/status", "", 200)
	request(t, s, "GET", "/api/repos/owner/repo/commits/abc/check-runs", "", 200)
	request(t, s, "GET", "/api/repos/owner/repo/commits/missing/status", "", 404)
	// Deleting a branch retains historical PRs and their JSON.
	deleted := strings.Replace(fixture, `"feature/hello world":true`, `"feature/hello world":false`, 1)
	request(t, s, "PUT", "/control/repos/owner/repo", deleted, 200)
	request(t, s, "GET", "/api/repos/owner/repo/git/ref/heads%2Ffeature%2Fhello%20world", "", 404)
	request(t, s, "GET", "/api/repos/owner/repo/pulls/7", "", 200)
	// Different repositories can use the same PR numbers and SHAs.
	request(t, s, "GET", "/api/repos/other/repo/pulls/7", "", 404)
}

func TestInvalidWritesAreAtomic(t *testing.T) {
	s := New()
	request(t, s, "PUT", "/control/repos/owner/repo", fixture, 200)
	before := request(t, s, "GET", "/control/repos/owner/repo", "", 200).Body.String()
	for _, bad := range []string{
		strings.Replace(fixture, `"number":7`, `"number":9`, 1),
		strings.Replace(fixture, `"owner":"owner"`, `"owner":"other"`, 1),
		strings.Replace(fixture, `"ref":"feature/hello world"`, `"ref":""`, 1),
		fixture + `{}`,
		`null`,
		`{broken`,
	} {
		request(t, s, "PUT", "/control/repos/owner/repo", bad, 400)
	}
	after := request(t, s, "GET", "/control/repos/owner/repo", "", 200).Body.String()
	if before != after {
		t.Fatal("failed write changed repository")
	}
}

func TestFaultMatchingAndHistory(t *testing.T) {
	s := New()
	request(t, s, "PUT", "/control/faults", `[{"id":"limit","path":"/repos/owner/repo/pulls","query":{"head":"owner:feature"},"status":403,"headers":{"Retry-After":"1"},"body":"not-json","remaining":1}]`, 200)
	request(t, s, "GET", "/api/repos/owner/repo/pulls?head=owner:other", "", 200)
	w := request(t, s, "GET", "/api/repos/owner/repo/pulls?head=owner:feature", "", 403)
	if w.Body.String() != "not-json" || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("fault not applied: %v %s", w.Header(), w.Body.String())
	}
	request(t, s, "GET", "/api/repos/owner/repo/pulls?head=owner:feature", "", 200)
	if s.requests[1].FaultID != "limit" || s.requests[1].Outcome != "served" || *s.faults[0].Remaining != 0 {
		t.Fatalf("invalid fault state: %+v %+v", s.requests, s.faults)
	}
	request(t, s, "PUT", "/control/faults", `[{"status":500,"remaining":null}]`, 200)
	request(t, s, "GET", "/api/repos/owner/repo/pulls", "", 500)
	request(t, s, "GET", "/api/repos/owner/repo/pulls", "", 500)
	request(t, s, "PUT", "/control/faults", `[]`, 200)
	for i := 0; i < historyLimit+10; i++ {
		request(t, s, "GET", "/api/repos/owner/repo/pulls", "", 200)
	}
	if len(s.requests) != historyLimit {
		t.Fatalf("unbounded history: %d", len(s.requests))
	}
	request(t, s, "POST", "/control/reset", "", 200)
	if len(s.requests)+len(s.repositories)+len(s.targets)+len(s.faults) != 0 {
		t.Fatal("reset did not clear all simulator state")
	}
}

func TestTransportFaults(t *testing.T) {
	s := New()
	server := httptest.NewServer(s)
	defer server.Close()
	request(t, s, "PUT", "/control/faults", `[{"delayMs":500,"remaining":null}]`, 200)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/repos/owner/repo/pulls", nil)
	if err != nil {
		t.Fatal(err)
	}
	if response, err := server.Client().Do(req); err == nil {
		response.Body.Close()
		t.Fatal("expected request timeout")
	}
	request(t, s, "PUT", "/control/faults", `[{"disconnect":true,"remaining":null}]`, 200)
	if response, err := server.Client().Get(server.URL + "/api/repos/owner/repo/pulls"); err == nil {
		response.Body.Close()
		t.Fatal("expected disconnected connection")
	}
}

func TestConcurrentPollingAndEditing(t *testing.T) {
	s := New()
	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				request(t, s, "PUT", "/control/repos/owner/repo", fixture, 200)
				request(t, s, "GET", "/api/repos/owner/repo/pulls?head=owner:feature", "", 200)
				request(t, s, "GET", "/control/state", "", 200)
			}
		}()
	}
	wg.Wait()
}

func TestUIWorksStandaloneAndMounted(t *testing.T) {
	for _, prefix := range []string{"", "/github"} {
		s := New()
		mux := http.NewServeMux()
		mux.Handle(prefix+"/", http.StripPrefix(prefix, s))
		server := httptest.NewServer(mux)
		for _, path := range []string{"/", "/app.js", "/style.css", "/control/state"} {
			response, err := server.Client().Get(server.URL + prefix + path)
			if err != nil {
				t.Fatal(err)
			}
			body, err := io.ReadAll(response.Body)
			response.Body.Close()
			if err != nil || response.StatusCode != 200 || len(body) == 0 {
				t.Fatalf("%s: %d %v", path, response.StatusCode, err)
			}
		}
		server.Close()
	}
}
