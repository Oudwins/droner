package remote

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Oudwins/droner/pkgs/droner/dronerd/githubmock"
	"github.com/Oudwins/droner/pkgs/droner/internals/env"
)

func TestGitHubMockThroughLiveClientAndPoller(t *testing.T) {
	mock := httptest.NewServer(http.StripPrefix("/github", githubmock.New()))
	defer mock.Close()
	// Exercise construction with a configured endpoint, including a trailing slash.
	configuration := env.Get()
	originalURL := configuration.GITHUB_API_BASE_URL
	configuration.GITHUB_API_BASE_URL = mock.URL + "/github/api/"
	t.Cleanup(func() { configuration.GITHUB_API_BASE_URL = originalURL })
	client := newLiveGitHubSDK()
	client.SetAuthToken("any-token-is-accepted")
	var events []BranchEvent
	provider := newGithubProviderDetailed(client, func(event BranchEvent) { events = append(events, event) }, time.Hour)
	defer provider.close()
	key := subscriptionKey{remoteURL: "git@github.com:owner/repo.git", branch: "feature/slash and space"}
	provider.subscribe(key)
	poll := func() {
		t.Helper()
		if err := provider.pollNext(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	put := func(path, body string) {
		t.Helper()
		req, err := http.NewRequest("PUT", mock.URL+"/github/control/"+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		response, err := mock.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			body, _ := io.ReadAll(response.Body)
			t.Fatalf("control write: %d %s", response.StatusCode, body)
		}
	}
	poll()
	if len(events) != 0 {
		t.Fatalf("initial missing branch emitted events: %+v", events)
	}
	const open = `{
 "owner":"owner","name":"repo","branches":{"feature/slash and space":true},
 "pulls":{"7":{"number":7,"state":"open","title":"Ship","draft":true,"mergeable":false,"mergeable_state":"dirty","updated_at":"2026-09-12T12:00:00Z","head":{"ref":"feature/slash and space","sha":"abc"},"base":{"ref":"main"},"requested_reviewers":[{"login":"bob"}],"requested_teams":[{"slug":"platform"}]}},
 "reviews":{"7":[{"user":{"login":"alice"},"state":"CHANGES_REQUESTED"}]},
 "commits":{"abc":{"status":{"state":"pending","statuses":[{"context":"build","state":"pending"}]},"checks":{"check_runs":[{"name":"tests","status":"completed","conclusion":"failure"}]}}}
}`
	put("repos/owner/repo", open)
	poll()
	if len(events) != 1 || events[0].Type != PRObserved {
		t.Fatalf("open PR events: %+v", events)
	}
	data, err := client.GetBranchData(context.Background(), key.remoteURL, key.branch)
	if err != nil || data.PullRequest == nil {
		t.Fatalf("get branch: %+v %v", data, err)
	}
	if !data.BranchExists || !data.PullRequest.Draft || data.PullRequest.Mergeable == nil || *data.PullRequest.Mergeable {
		t.Fatalf("lost PR fields: %+v", data)
	}
	if summary := summarizeCI(data.PullRequest.CI); summary.State != "failing" || len(summary.Statuses) != 2 {
		t.Fatalf("CI: %+v", summary)
	}
	if summary := summarizeReviews(data.PullRequest.Reviews); !slices.Equal(summary.ChangesRequested, []string{"alice"}) {
		t.Fatalf("reviews: %+v", summary)
	}
	// A transport error must not replace the provider's previous observation.
	put("faults", `[{"path":"/repos/owner/repo/pulls/7/reviews","status":429,"body":"rate limited","remaining":1}]`)
	if err := provider.pollNext(context.Background()); err == nil {
		t.Fatal("expected rate-limit error")
	}
	if len(events) != 1 {
		t.Fatal("failed poll emitted events")
	}
	poll()
	if len(events) != 1 {
		t.Fatal("unchanged state emitted duplicate events")
	}
	merged := strings.Replace(open, `"state":"open"`, `"state":"closed","merged_at":"2026-09-12T12:01:00Z","closed_at":"2026-09-12T12:01:00Z"`, 1)
	put("repos/owner/repo", merged)
	poll()
	if len(events) != 4 || events[2].Type != PRClosed || events[3].Type != PRMerged {
		t.Fatalf("merge events: %+v", events)
	}
	deleted := strings.Replace(merged, `"feature/slash and space":true`, `"feature/slash and space":false`, 1)
	put("repos/owner/repo", deleted)
	poll()
	if events[len(events)-1].Type != BranchDeleted {
		t.Fatalf("missing branch-deleted event: %+v", events)
	}
	response, err := mock.Client().Get(mock.URL + "/github/control/state")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var state struct {
		Targets []githubmock.Target `json:"targets"`
	}
	if err := json.NewDecoder(response.Body).Decode(&state); err != nil || len(state.Targets) != 1 || state.Targets[0].Branch != key.branch {
		t.Fatalf("discovery: %+v %v", state, err)
	}
}
