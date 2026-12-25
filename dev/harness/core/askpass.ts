/**
 * sudo asks where a terminal is, and only without one through `$SUDO_ASKPASS`. agy runs a shell command in a
 * terminal of its own that nobody sees, so the password prompt waited there unseen. A command that names sudo
 * runs in a session with no terminal instead: sudo then calls the helper, which asks in the dashboard. sudo
 * also skips the helper without `DISPLAY`, though this one opens no window.
 */
const SUDO = /(?:^|[\s;&|(`'"/])sudo(?=$|[\s;&|)`'"])/;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** `command` in a session without a terminal when it calls sudo, else unchanged. */
export function asksInDashboard(command: string): string {
	if (!SUDO.test(command)) return command;
	const helper = 'export SUDO_ASKPASS="${SUDO_ASKPASS:-$HOME/.local/bin/askpass-dashboard}" DISPLAY="${DISPLAY:-:0}"';
	return `${helper}; exec setsid --wait bash -c ${quote(command)} </dev/null`;
}
