package conf

import z "github.com/Oudwins/zog"

type AutoRebaseConfig struct {
	Enabled          bool   `json:"enabled" zog:"enabled"`
	Remote           string `json:"remote" zog:"remote"`
	BaseBranch       string `json:"baseBranch" zog:"baseBranch"`
	IncludeDrafts    bool   `json:"includeDrafts" zog:"includeDrafts"`
	ResolveConflicts bool   `json:"resolveConflicts" zog:"resolveConflicts"`
	Push             bool   `json:"push" zog:"push"`
	TimeoutSeconds   int    `json:"timeoutSeconds" zog:"timeoutSeconds"`
	Model            string `json:"model" zog:"model"`
	AgentName        string `json:"agentName" zog:"agentName"`
	Prompt           string `json:"prompt" zog:"prompt"`
}

const DefaultRebasePrompt = `The pull request for branch {branch} conflicts with {baseBranch}. Droner fetched {remote}/{baseBranch} and started a rebase in this worktree. Resolve the conflicts while preserving the intent of both branches, stage the resolved files, and run git rebase --continue (with GIT_EDITOR=true) until the rebase is complete. Run the relevant tests and fix any issues caused by the rebase. {pushInstruction}`

var autoRebaseConfigSchema = z.Struct(z.Shape{
	"Enabled":          z.Bool().Default(true),
	"Remote":           z.String().Trim().Min(1).Default("origin"),
	"BaseBranch":       z.String().Trim().Default("main"),
	"IncludeDrafts":    z.Bool().Default(false),
	"ResolveConflicts": z.Bool().Default(true),
	"Push":             z.Bool().Default(false),
	"TimeoutSeconds":   z.Int().GTE(1).Default(120),
	"Model":            z.String().Trim().Default(""),
	"AgentName":        z.String().Trim().Default("build"),
	"Prompt":           z.String().Trim().Min(1).Default(DefaultRebasePrompt),
})
