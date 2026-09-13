package githubmock

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (s *Server) serveGitHub(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	path := strings.TrimPrefix(r.URL.Path, "/api")
	s.mu.Lock()
	generation := s.generation
	status, body := s.resolve(r, path)
	fault := s.matchFault(r, path)
	s.mu.Unlock()

	headers := map[string]string{"Content-Type": "application/json"}
	if fault.Status != 0 {
		status = fault.Status
	}
	if fault.Body != nil {
		body = []byte(*fault.Body)
	}
	for name, value := range fault.Headers {
		headers[http.CanonicalHeaderKey(name)] = value
	}
	outcome := "served"
	defer func() {
		truncated := len(body) > historyBodyLimit
		if truncated {
			body = body[:historyBodyLimit]
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		// In-flight requests from before a reset must not repopulate the journal.
		if generation != s.generation {
			return
		}
		s.requests = append(s.requests, Request{
			At: started.UTC(), Method: r.Method, Path: path + querySuffix(r),
			Status: status, Headers: headers, Body: string(body), Truncated: truncated,
			DurationMS: time.Since(started).Milliseconds(), FaultID: fault.ID, Outcome: outcome,
		})
		if len(s.requests) > historyLimit {
			copy(s.requests, s.requests[len(s.requests)-historyLimit:])
			s.requests = s.requests[:historyLimit]
		}
	}()
	if fault.DelayMS > 0 {
		timer := time.NewTimer(time.Duration(fault.DelayMS) * time.Millisecond)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			status, body, outcome = 0, nil, "cancelled"
			return
		case <-timer.C:
		}
	}
	if fault.Disconnect {
		status, body, outcome = 0, nil, "disconnected"
		panic(http.ErrAbortHandler)
	}
	for name, value := range headers {
		w.Header().Set(name, value)
	}
	w.WriteHeader(status)
	if _, err := w.Write(body); err != nil {
		outcome = "write failed"
	}
}

func querySuffix(r *http.Request) string {
	if r.URL.RawQuery == "" {
		return ""
	}
	return "?" + r.URL.RawQuery
}

// Called with the mutex held. Response bytes are immutable after unlocking.
func (s *Server) resolve(r *http.Request, path string) (int, []byte) {
	if r.Method != http.MethodGet {
		return http.StatusMethodNotAllowed, []byte(`{"message":"Method Not Allowed"}`)
	}
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	missing := []byte(`{"message":"Not Found","documentation_url":"https://docs.github.com/rest","status":"404"}`)
	if len(parts) < 4 || parts[0] != "repos" || parts[1] == "" || parts[2] == "" {
		return http.StatusNotFound, missing
	}
	owner, name := parts[1], parts[2]
	repo := s.repositories[repoKey{owner, name}]
	resource := strings.Join(parts[3:], "/")
	if strings.HasPrefix(resource, "git/ref/heads/") {
		branch := strings.TrimPrefix(resource, "git/ref/heads/")
		s.discover(owner, name, branch)
		if !repo.Branches[branch] {
			return http.StatusNotFound, missing
		}
		body, _ := json.Marshal(map[string]any{"ref": "refs/heads/" + branch})
		return http.StatusOK, body
	}
	if resource == "pulls" {
		q := r.URL.Query()
		head := q.Get("head")
		_, branch, filtered := strings.Cut(head, ":")
		if filtered {
			s.discover(owner, name, branch)
		}
		state := q.Get("state")
		if state == "" {
			state = "open"
		}
		numbers := make([]int, 0, len(repo.Pulls))
		for key := range repo.Pulls {
			number, _ := strconv.Atoi(key)
			numbers = append(numbers, number)
		}
		sort.Sort(sort.Reverse(sort.IntSlice(numbers)))
		pulls := []json.RawMessage{}
		for _, number := range numbers {
			raw := repo.Pulls[strconv.Itoa(number)]
			var pull pullIdentity
			_ = json.Unmarshal(raw, &pull) // Validated on control API writes.
			label := pull.Head.Label
			if label == "" {
				label = owner + ":" + pull.Head.Ref
			}
			if head != "" && label != head {
				continue
			}
			if state != "all" && state != pull.State {
				continue
			}
			pulls = append(pulls, raw)
		}
		body, _ := json.Marshal(pulls)
		return http.StatusOK, body
	}
	if parts[3] == "pulls" && len(parts) >= 5 {
		number := parts[4]
		raw, ok := repo.Pulls[number]
		if !ok {
			return http.StatusNotFound, missing
		}
		if len(parts) == 5 {
			return http.StatusOK, raw
		}
		if len(parts) == 6 && parts[5] == "reviews" {
			if reviews, ok := repo.Reviews[number]; ok {
				return http.StatusOK, reviews
			}
			return http.StatusOK, []byte(`[]`)
		}
	}
	if parts[3] == "commits" && len(parts) == 6 {
		commit, ok := repo.Commits[parts[4]]
		if ok {
			switch parts[5] {
			case "status":
				return http.StatusOK, commit.Status
			case "check-runs":
				return http.StatusOK, commit.Checks
			}
		}
	}
	return http.StatusNotFound, missing
}

func (s *Server) matchFault(r *http.Request, path string) Fault {
	for i := range s.faults {
		f := &s.faults[i]
		if (f.Remaining != nil && *f.Remaining == 0) || (f.Method != "" && f.Method != r.Method) || (f.Path != "" && f.Path != path) {
			continue
		}
		matches := true
		for name, value := range f.Query {
			if r.URL.Query().Get(name) != value {
				matches = false
				break
			}
		}
		if !matches {
			continue
		}
		if f.Remaining != nil {
			*f.Remaining--
		}
		return *f
	}
	return Fault{}
}
