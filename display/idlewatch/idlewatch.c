/*
 * idlewatch — prints one line per change in user input activity on Wayland, using
 * ext-idle-notify-v1 v2's input idle notification (ignores idle inhibitors such as video players):
 *   "idle <unix-ms>"     the time input stopped (reported once input has been quiet for --quiet-ms)
 *   "resumed <unix-ms>"  input started again
 * Input counts as active until the first "idle" line. Creates no surface.
 *
 * Usage: idlewatch [--parent PID] [--quiet-ms MS]
 *   --parent PID    exit unless PID is the parent, and die with it (also on SIGKILL)
 *   --quiet-ms MS   quiet time before "idle" (default 1000; 0 prints a pair per input event)
 * Exit: 1 no Wayland display or parent gone, 2 compositor lacks ext_idle_notifier_v1 v2, 64 usage.
 */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "ext-idle-notify-v1-client-protocol.h"

static long quiet_ms = 1000;

static struct wl_seat *seat;
static struct ext_idle_notifier_v1 *notifier;

static long long now_ms(void) {
	struct timespec t;
	clock_gettime(CLOCK_REALTIME, &t);
	return (long long)t.tv_sec * 1000LL + t.tv_nsec / 1000000LL;
}

static void emit(const char *event, long long at) {
	if (printf("%s %lld\n", event, at) < 0 || fflush(stdout) != 0) _exit(1);
}

static void on_idled(void *data, struct ext_idle_notification_v1 *n) {
	(void)data;
	(void)n;
	emit("idle", now_ms() - quiet_ms);
}

static void on_resumed(void *data, struct ext_idle_notification_v1 *n) {
	(void)data;
	(void)n;
	emit("resumed", now_ms());
}

static const struct ext_idle_notification_v1_listener listener = {.idled = on_idled, .resumed = on_resumed};

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version) {
	(void)data;
	if (!seat && strcmp(interface, wl_seat_interface.name) == 0)
		seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
	else if (strcmp(interface, ext_idle_notifier_v1_interface.name) == 0 && version >= 2)
		notifier = wl_registry_bind(registry, name, &ext_idle_notifier_v1_interface, 2);
}

static void global_remove(void *data, struct wl_registry *registry, uint32_t name) {
	(void)data;
	(void)registry;
	(void)name;
}

static const struct wl_registry_listener registry_listener = {global, global_remove};

static int usage(void) {
	fprintf(stderr, "usage: idlewatch [--parent PID] [--quiet-ms MS]\n");
	return 64;
}

int main(int argc, char **argv) {
	pid_t parent = 0;
	for (int i = 1; i < argc; i++) {
		char *end = NULL;
		if (strcmp(argv[i], "--parent") == 0 && i + 1 < argc) {
			parent = (pid_t)strtol(argv[++i], &end, 10);
			if (*end || parent <= 1) return usage();
		} else if (strcmp(argv[i], "--quiet-ms") == 0 && i + 1 < argc) {
			quiet_ms = strtol(argv[++i], &end, 10);
			if (*end || quiet_ms < 0) return usage();
		} else {
			return usage();
		}
	}
	/* Node/Bun ignore SIGPIPE across exec; restore the default so a closed pipe ends this process. */
	signal(SIGPIPE, SIG_DFL);
	/* With --parent: die with it even on SIGKILL, and notice one that died before PDEATHSIG was set. */
	if (parent) {
		prctl(PR_SET_PDEATHSIG, SIGTERM);
		if (getppid() != parent) return 1;
	}

	struct wl_display *display = wl_display_connect(NULL);
	if (!display) {
		fprintf(stderr, "idlewatch: no Wayland display\n");
		return 1;
	}
	struct wl_registry *registry = wl_display_get_registry(display);
	wl_registry_add_listener(registry, &registry_listener, NULL);
	wl_display_roundtrip(display);
	if (!seat || !notifier) {
		fprintf(stderr, "idlewatch: ext_idle_notifier_v1 v2 or wl_seat missing\n");
		return 2;
	}
	struct ext_idle_notification_v1 *input = ext_idle_notifier_v1_get_input_idle_notification(notifier, (uint32_t)quiet_ms, seat);
	ext_idle_notification_v1_add_listener(input, &listener, NULL);
	while (wl_display_dispatch(display) != -1) {
	}
	return 0;
}
