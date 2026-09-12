package tui

import (
	"context"
	"os/exec"
	"testing"
)

func TestLoadPiSlashCommandsIgnoresNotificationsAndSortsCommands(t *testing.T) {
	original := execSlashCommand
	execSlashCommand = func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		return exec.CommandContext(ctx, "sh", "-c", `printf '%s\n' '{"type":"extension_ui_request","id":"notice"}' '{"id":"droner-commands","type":"response","command":"get_commands","success":true,"data":{"commands":[{"name":"zeta","description":"Last"},{"name":"alpha","description":"First"}]}}'`)
	}
	t.Cleanup(func() { execSlashCommand = original })

	commands, err := loadPiSlashCommands(t.TempDir())
	if err != nil {
		t.Fatalf("loadPiSlashCommands: %v", err)
	}
	if len(commands) != 2 {
		t.Fatalf("commands = %#v", commands)
	}
	if commands[0].Name != "alpha" || commands[0].Description != "First" || commands[1].Name != "zeta" {
		t.Fatalf("commands = %#v", commands)
	}
}
