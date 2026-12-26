# Completion of synd on Tab. In .bashrc:
#   eval "$(synd completions bash)"
_synd() {
    local cur="${COMP_WORDS[COMP_CWORD]}" prev="${COMP_WORDS[COMP_CWORD-1]}" command="${COMP_WORDS[1]}" flags="" word file
    COMPREPLY=()
    if [ "$COMP_CWORD" -eq 1 ]; then
        COMPREPLY=($(compgen -W "@COMMANDS@" -- "$cur"))
        return
    fi
    # What follows `--` belongs to the program.
    for word in "${COMP_WORDS[@]:0:COMP_CWORD}"; do
        if [ "$word" = "--" ]; then
            compopt -o default 2>/dev/null
            return
        fi
    done
    case "$prev" in
        --target) COMPREPLY=($(compgen -W "@TARGETS@" -- "$cur")); return ;;
        --template) COMPREPLY=($(compgen -W "@TEMPLATES@" -- "$cur")); return ;;
        --emit) COMPREPLY=($(compgen -W "ir" -- "$cur")); return ;;
        --diagnostic-format) COMPREPLY=($(compgen -W "text json" -- "$cur")); return ;;
        --out|--json) compopt -o default 2>/dev/null; return ;;
    esac
    if [[ "$cur" == -* ]]; then
        case "$command" in
@FLAGS@
        esac
        COMPREPLY=($(compgen -W "$flags" -- "$cur"))
        return
    fi
    case "$command" in
        completions) COMPREPLY=($(compgen -W "@SHELLS@" -- "$cur")); return ;;
        packages) COMPREPLY=($(compgen -W "open clean" -- "$cur")); return ;;
        help) COMPREPLY=($(compgen -W "@COMMANDS@" -- "$cur")); return ;;
    esac
    # With `compopt` readline escapes the names it puts into the line. Bash 3.2 of macOS has none, so they are escaped here.
    # Behind a quote that is still open there is no escaping that fits, so only the names that need none are offered.
    local isEscaped="" isQuoted="" escaped
    if ! compopt -o filenames 2>/dev/null; then
        isEscaped=1
        if [[ "$cur" == [\'\"]* ]]; then
            isQuoted=1
            cur="${cur:1}"
        fi
        cur="${cur//\\/}"
    fi
    while IFS= read -r file; do
        if [[ "$file" == *[[:cntrl:]]* ]] || { [ ! -d "$file" ] && [[ "$file" != *.synd ]]; }; then
            continue
        fi
        if [ -n "$isEscaped" ]; then
            printf -v escaped '%q' "$file"
            if [ -z "$isQuoted" ]; then
                file="$escaped"
            elif [ "$escaped" != "$file" ]; then
                continue
            fi
        fi
        COMPREPLY+=("$file")
    done < <(compgen -f -- "$cur")
}
complete -F _synd synd synd.exe
