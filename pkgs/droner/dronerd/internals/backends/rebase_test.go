package backends

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/events/sessions"
	"github.com/Oudwins/droner/pkgs/droner/internals/conf"
	"github.com/Oudwins/droner/pkgs/droner/internals/messages"
)

func rebaseGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

func writeRebaseFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestLocalRebaseSession(t *testing.T) {
	for _, scenario := range []string{"conflicts", "clean", "push", "dirty", "unfinished", "fetch-failure", "wrong-branch", "canceled"} {
		t.Run(scenario, func(t *testing.T) {
			t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
			t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
			t.Setenv("GIT_AUTHOR_NAME", "Test")
			t.Setenv("GIT_AUTHOR_EMAIL", "test@example.com")
			t.Setenv("GIT_COMMITTER_NAME", "Test")
			t.Setenv("GIT_COMMITTER_EMAIL", "test@example.com")
			root := t.TempDir()
			origin, repo, worktree := filepath.Join(root, "origin"), filepath.Join(root, "repo"), filepath.Join(root, "worktree")
			rebaseGit(t, root, "init", "-b", "main", origin)
			writeRebaseFile(t, origin, "fixture.txt", "original\n")
			rebaseGit(t, origin, "add", ".")
			rebaseGit(t, origin, "commit", "-m", "initial")
			originalMain := rebaseGit(t, origin, "rev-parse", "HEAD")
			rebaseGit(t, root, "clone", origin, repo)
			rebaseGit(t, repo, "worktree", "add", "-b", "feature", worktree)
			file := "feature.txt"
			if scenario == "conflicts" {
				file = "fixture.txt"
			}
			writeRebaseFile(t, worktree, file, "feature\n")
			rebaseGit(t, worktree, "add", ".")
			rebaseGit(t, worktree, "commit", "-m", "feature")
			head := rebaseGit(t, worktree, "rev-parse", "HEAD")
			rebaseGit(t, worktree, "push", "origin", "feature")
			writeRebaseFile(t, origin, "fixture.txt", "latest main\n")
			rebaseGit(t, origin, "add", ".")
			rebaseGit(t, origin, "commit", "-m", "advance main")
			latestMain := rebaseGit(t, origin, "rev-parse", "HEAD")
			session := sessions.State{Branch: "feature", RepoPath: repo, WorktreePath: worktree, PRMergeability: sessions.PRMergeability{HeadSHA: head}}
			config := conf.AutoRebaseConfig{Remote: "origin", BaseBranch: "main", Push: scenario == "push"}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			wantErr := false
			switch scenario {
			case "dirty":
				writeRebaseFile(t, worktree, "feature.txt", "uncommitted\n")
				wantErr = true
			case "unfinished":
				path := rebaseGit(t, worktree, "rev-parse", "--git-path", "rebase-merge")
				if err := os.MkdirAll(path, 0o755); err != nil {
					t.Fatal(err)
				}
				wantErr = true
			case "fetch-failure":
				config.Remote = "missing-remote"
				wantErr = true
			case "wrong-branch":
				session.Branch = "other"
				wantErr = true
			case "canceled":
				cancel()
				wantErr = true
			}
			conflicts, err := (LocalBackend{}).RebaseSession(ctx, session, config)
			if (err != nil) != wantErr || conflicts != (scenario == "conflicts") {
				t.Fatalf("conflicts=%v, err=%v", conflicts, err)
			}
			if got := rebaseGit(t, repo, "rev-parse", "refs/heads/main"); got != originalMain {
				t.Fatal("modified the main worktree branch")
			}
			if scenario == "conflicts" {
				if got := rebaseGit(t, worktree, "diff", "--name-only", "--diff-filter=U"); got != "fixture.txt" {
					t.Fatalf("conflicts not left for resolver: %s", got)
				}
				if rebaseGit(t, worktree, "rev-parse", "HEAD") != latestMain {
					t.Fatal("did not fetch latest main")
				}
			} else if !wantErr {
				rebaseGit(t, worktree, "merge-base", "--is-ancestor", latestMain, "HEAD")
				if got := rebaseGit(t, worktree, "show", "HEAD:feature.txt"); got != "feature" {
					t.Fatal("lost feature commit")
				}
			} else if got := rebaseGit(t, worktree, "rev-parse", "HEAD"); got != head {
				t.Fatal("failed precondition changed HEAD")
			}
			remoteHead := rebaseGit(t, origin, "rev-parse", "feature")
			if scenario == "push" {
				if remoteHead != rebaseGit(t, worktree, "rev-parse", "HEAD") {
					t.Fatal("did not push rebase")
				}
			} else if remoteHead != head {
				t.Fatal("pushed without configuration")
			}
			if scenario == "dirty" {
				data, err := os.ReadFile(filepath.Join(worktree, "feature.txt"))
				if err != nil || string(data) != "uncommitted\n" {
					t.Fatal("lost uncommitted changes")
				}
			}
		})
	}
}

func TestResumeOpenCodeAgent(t *testing.T) {
	for _, existing := range []bool{true, false} {
		t.Run(map[bool]string{true: "existing", false: "new"}[existing], func(t *testing.T) {
			worktree := t.TempDir()
			prompted, created := false, false
			mux := http.NewServeMux()
			mux.HandleFunc("/global/health", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
			mux.HandleFunc("/session", func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Query().Get("directory") != worktree {
					t.Error("wrong directory")
				}
				w.Header().Set("Content-Type", "application/json")
				if r.Method == http.MethodPost {
					created = true
					_ = json.NewEncoder(w).Encode(map[string]any{"id": "resolver"})
				} else if existing {
					_ = json.NewEncoder(w).Encode([]map[string]any{{"id": "resolver"}})
				} else {
					_, _ = w.Write([]byte("[]"))
				}
			})
			mux.HandleFunc("/session/resolver/prompt_async", func(w http.ResponseWriter, r *http.Request) {
				prompted = true
				if r.URL.Query().Get("directory") != worktree {
					t.Error("wrong prompt directory")
				}
				var payload struct {
					Agent string `json:"agent"`
					Model struct {
						ProviderID string `json:"providerID"`
						ModelID    string `json:"modelID"`
					} `json:"model"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					t.Error(err)
				}
				if payload.Agent != "resolver" || payload.Model.ProviderID != "provider" || payload.Model.ModelID != "model" {
					t.Errorf("payload: %+v", payload)
				}
				w.WriteHeader(http.StatusNoContent)
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			err := (LocalBackend{}).ResumeAgent(context.Background(), sessions.State{WorktreePath: worktree}, AgentConfig{Harness: conf.HarnessOpenCode, Opencode: opencodeConfigFromServer(t, server), Model: "provider/model", AgentName: "resolver", Message: &messages.Message{Parts: []messages.MessagePart{messages.NewTextPart("resolve conflicts")}}})
			if err != nil {
				t.Fatal(err)
			}
			if !prompted || created == existing {
				t.Fatalf("prompted=%v created=%v", prompted, created)
			}
		})
	}
}

func TestResumePiAgent(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", root)
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	logPath := filepath.Join(root, "tmux-args")
	t.Setenv("TMUX_ARGS_LOG", logPath)
	if err := os.WriteFile(filepath.Join(root, "tmux"), []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$TMUX_ARGS_LOG\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	original := execLookPath
	execLookPath = func(string) (string, error) { return "/bin/pi", nil }
	t.Cleanup(func() { execLookPath = original })
	session := sessions.State{StreamID: "pi-rebase", TmuxSessionName: "repo#feature", WorktreePath: root}
	config := AgentConfig{Harness: conf.HarnessPi, Model: "provider/resolver", Message: &messages.Message{Parts: []messages.MessagePart{messages.NewTextPart("resolve conflicts")}}}
	if err := (LocalBackend{}).ResumeAgent(context.Background(), session, config); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"respawn-pane\n-k\n-t\n=repo#feature:pi\n", "--continue", "--model 'provider/resolver'", "DRONER_SESSION_ID='pi-rebase'", "/droner-start "} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("missing %q in %s", want, data)
		}
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		t.Fatal(err)
	}
	input, err := os.ReadFile(filepath.Join(cache, "droner", "pi", "input", session.StreamID+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var envelope piInputEnvelope
	if err := json.Unmarshal(input, &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Text != "resolve conflicts" || envelope.Kind != "user_input" {
		t.Fatalf("input: %+v", envelope)
	}
}
