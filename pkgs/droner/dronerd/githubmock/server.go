package githubmock

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const historyLimit = 200
const historyBodyLimit = 64 * 1024

type repoKey struct{ owner, repo string }
type targetKey struct{ owner, repo, branch string }

type Server struct {
	mu           sync.Mutex
	repositories map[repoKey]Repository
	targets      map[targetKey]Target
	faults       []Fault
	requests     []Request
	generation   uint64
}

func New() *Server {
	return &Server{
		repositories: make(map[repoKey]Repository),
		targets:      make(map[targetKey]Target),
		faults:       []Fault{},
		requests:     []Request{},
	}
}

// ServeHTTP is mount-independent: /api is GitHub-compatible, /control owns
// simulator state, and / serves the UI. No authentication is required.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case strings.HasPrefix(r.URL.Path, "/api/"):
		s.serveGitHub(w, r)
	case strings.HasPrefix(r.URL.Path, "/control/"):
		s.serveControl(w, r)
	default:
		s.serveUI(w, r)
	}
}

func emptyRepository(owner, name string) Repository {
	return Repository{Owner: owner, Name: name, Branches: map[string]bool{}, Pulls: map[string]json.RawMessage{}, Reviews: map[string]json.RawMessage{}, Commits: map[string]Commit{}}
}

func (s *Server) serveControl(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/control/")
	if path == "state" && r.Method == http.MethodGet {
		s.mu.Lock()
		repos := make([]Repository, 0, len(s.repositories))
		for _, repo := range s.repositories {
			repos = append(repos, repo)
		}
		targets := make([]Target, 0, len(s.targets))
		for _, target := range s.targets {
			targets = append(targets, target)
		}
		sort.Slice(repos, func(i, j int) bool { return repos[i].Owner+"/"+repos[i].Name < repos[j].Owner+"/"+repos[j].Name })
		sort.Slice(targets, func(i, j int) bool {
			return targets[i].Owner+"/"+targets[i].Repo+":"+targets[i].Branch < targets[j].Owner+"/"+targets[j].Repo+":"+targets[j].Branch
		})
		body, err := json.Marshal(struct {
			Repositories []Repository `json:"repositories"`
			Targets      []Target     `json:"targets"`
			Faults       []Fault      `json:"faults"`
			Requests     []Request    `json:"requests"`
		}{repos, targets, s.faults, s.requests})
		s.mu.Unlock()
		writeEncoded(w, body, err)
		return
	}
	if path == "reset" && r.Method == http.MethodPost {
		s.mu.Lock()
		s.repositories = make(map[repoKey]Repository)
		s.targets = make(map[targetKey]Target)
		s.faults = []Fault{}
		s.requests = []Request{}
		s.generation++
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]bool{"reset": true})
		return
	}
	if path == "targets" && r.Method == http.MethodDelete {
		q := r.URL.Query()
		s.mu.Lock()
		delete(s.targets, targetKey{q.Get("owner"), q.Get("repo"), q.Get("branch")})
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if path == "faults" && r.Method == http.MethodPut {
		faults := []Fault{}
		if err := decodeBody(w, r, &faults); err != nil {
			writeError(w, err)
			return
		}
		if faults == nil {
			faults = []Fault{}
		}
		ids := map[string]bool{}
		for i := range faults {
			f := &faults[i]
			if f.ID == "" {
				f.ID = fmt.Sprintf("rule-%d", i+1)
			}
			if ids[f.ID] || f.DelayMS < 0 || f.DelayMS > 600000 || (f.Status != 0 && (f.Status < 200 || f.Status > 599)) || (f.Remaining != nil && *f.Remaining < 0) {
				writeError(w, fmt.Errorf("invalid fault %q: use unique IDs, status 200–599 or 0, delay 0–600000 ms, and nonnegative remaining", f.ID))
				return
			}
			ids[f.ID] = true
		}
		s.mu.Lock()
		s.faults = faults
		body, err := json.Marshal(s.faults)
		s.mu.Unlock()
		writeEncoded(w, body, err)
		return
	}
	parts := strings.Split(path, "/")
	if len(parts) == 3 && parts[0] == "repos" && parts[1] != "" && parts[2] != "" {
		key := repoKey{parts[1], parts[2]}
		switch r.Method {
		case http.MethodGet:
			s.mu.Lock()
			repo, ok := s.repositories[key]
			if !ok {
				repo = emptyRepository(key.owner, key.repo)
			}
			body, err := json.Marshal(repo)
			s.mu.Unlock()
			writeEncoded(w, body, err)
			return
		case http.MethodPut:
			var repo Repository
			if err := decodeBody(w, r, &repo); err != nil {
				writeError(w, err)
				return
			}
			if err := validateRepository(repo, key); err != nil {
				writeError(w, err)
				return
			}
			s.mu.Lock()
			s.repositories[key] = repo
			s.mu.Unlock()
			writeJSON(w, http.StatusOK, repo)
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"message": "unknown control endpoint or method"})
}

// Decode only routing fields; all other JSON is retained verbatim.
type pullIdentity struct {
	Number int    `json:"number"`
	State  string `json:"state"`
	Head   struct {
		Ref   string `json:"ref"`
		SHA   string `json:"sha"`
		Label string `json:"label"`
	} `json:"head"`
}

func validateRepository(repo Repository, key repoKey) error {
	if repo.Owner != key.owner || repo.Name != key.repo {
		return fmt.Errorf("owner and name must match the repository URL")
	}
	if repo.Branches == nil || repo.Pulls == nil || repo.Reviews == nil || repo.Commits == nil {
		return fmt.Errorf("branches, pulls, reviews, and commits must be objects")
	}
	for branch := range repo.Branches {
		if strings.TrimSpace(branch) == "" {
			return fmt.Errorf("branch names must not be empty")
		}
	}
	for number, raw := range repo.Pulls {
		var pull pullIdentity
		if err := json.Unmarshal(raw, &pull); err != nil || pull.Number <= 0 || strconv.Itoa(pull.Number) != number || pull.Head.Ref == "" {
			return fmt.Errorf("pull %q must have a matching positive number and head.ref", number)
		}
	}
	for number, raw := range repo.Reviews {
		if _, ok := repo.Pulls[number]; !ok || !isJSONContainer(raw, '[') {
			return fmt.Errorf("reviews %q must be an array belonging to a stored pull request", number)
		}
	}
	for sha, commit := range repo.Commits {
		if strings.TrimSpace(sha) == "" || !isJSONContainer(commit.Status, '{') || !isJSONContainer(commit.Checks, '{') {
			return fmt.Errorf("commit %q needs status and checks objects", sha)
		}
	}
	return nil
}

func isJSONContainer(raw json.RawMessage, opening byte) bool {
	text := strings.TrimSpace(string(raw))
	return len(text) > 0 && text[0] == opening && json.Valid(raw)
}

func decodeBody(w http.ResponseWriter, r *http.Request, value any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 4*1024*1024)
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(value); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("expected a single JSON value")
	}
	return nil
}

func writeError(w http.ResponseWriter, err error) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"message": err.Error()})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeEncoded(w http.ResponseWriter, body []byte, err error) {
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(body)
}

func (s *Server) discover(owner, repo, branch string) {
	if branch == "" {
		return
	}
	key := targetKey{owner, repo, branch}
	target, ok := s.targets[key]
	if !ok {
		target = Target{Owner: owner, Repo: repo, Branch: branch, FirstSeen: time.Now().UTC()}
	}
	target.LastSeen = time.Now().UTC()
	target.RequestCount++
	s.targets[key] = target
}
