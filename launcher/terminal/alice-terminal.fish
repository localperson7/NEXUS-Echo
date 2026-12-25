# Alice Terminal — sourced by `fish --init-command`, i.e. after the user's own config.fish.
#
# This stays a normal, complete Fish shell: history, completion, syntax highlighting, job control,
# exit status, resize, Ctrl+C and Ctrl+D are untouched, and no builtin (cd, clear, exit, …) is
# redefined. Only the greeting, the prompt, the window title and `alice` completions are added.

if set -q ALICE_LAUNCHER_BIN; and not contains -- $ALICE_LAUNCHER_BIN $PATH
    set -gx PATH $ALICE_LAUNCHER_BIN $PATH
end
set -g ALICE_TERMINAL 1

function fish_greeting
    __alice_greeting
    # Until the first command runs, the screen holds only the greeting: redraw it for the new
    # size instead of letting the terminal re-wrap its lines (see __alice_on_winch).
    set -g __alice_pristine 1
end

function __alice_greeting
    # alicefetch measures the window and fits every line to it, the hint line included.
    alicefetch --greeting
end

function __alice_on_preexec --on-event fish_preexec
    set -e __alice_pristine
end

function __alice_on_winch --on-signal WINCH
    set -q __alice_pristine; or return
    test -z "$(commandline)"; or return
    printf '\e[H\e[2J\e[3J'
    __alice_greeting
    commandline -f repaint
end

function fish_prompt
    set -l last $status
    set -l git (fish_git_prompt ' %s' 2>/dev/null)
    printf '%s[ %secho%s ] %s%s%s' (set_color 6b7278) (set_color --bold e9ecee) (set_color normal; set_color 6b7278) (set_color a9b0b5) (prompt_pwd) "$git"
    if test $last -ne 0
        printf ' %s[%s]' (set_color d68f8f) $last
    end
    printf '%s ❯ %s' (set_color e9ecee) (set_color normal)
end

# Cheap indicator: reads the launcher's prompt-state file and checks that PID is an ane-backend.
# It never runs network checks on every prompt; `alice status` gives the verified answer.
function fish_right_prompt
    if set -q ALICE_RUNTIME_DIR; and test -r $ALICE_RUNTIME_DIR/prompt-state
        set -l pid (string replace -r -f '^pid=(\d+)$' '$1' <$ALICE_RUNTIME_DIR/prompt-state)
        if test -n "$pid"; and test -r /proc/$pid/comm; and test (cat /proc/$pid/comm 2>/dev/null) = ane-backend
            printf '%s● Echo%s' (set_color e9ecee) (set_color normal)
            return
        end
    end
    printf '%s○ Echo offline%s' (set_color 6b7278) (set_color normal)
end

function fish_title
    echo 'Untitled Echo Terminal — '(prompt_pwd)
end

# `alice` itself is a real command (launcher/bin/alice, also in ~/.local/bin), so `alice web`,
# `alice status`, … behave the same here, in any other shell and in scripts.

complete -c alice -f -n __fish_use_subcommand -a 'help web on off status restart terminal fetch health clock rgb spotify info metrics logs'
complete -c alice -f -n '__fish_seen_subcommand_from clock rgb spotify' -a status
complete -c alice -f -n '__fish_seen_subcommand_from logs' -a 'backend terminal launcher build'
