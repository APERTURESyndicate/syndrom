# Completion of synd on Tab. In .zshrc, after compinit:
#   eval "$(synd completions zsh)"
_synd() {
    local flags="" command="${words[2]}"
    if (( CURRENT == 2 )); then
        compadd -- ${=:-"@COMMANDS@"}
        return
    fi
    # What follows `--` belongs to the program.
    if (( ${words[(i)--]} < CURRENT )); then
        _files
        return
    fi
    case "${words[CURRENT-1]}" in
        --target) compadd -- ${=:-"@TARGETS@"}; return ;;
        --template) compadd -- ${=:-"@TEMPLATES@"}; return ;;
        --emit) compadd -- ir; return ;;
        --diagnostic-format) compadd -- text json; return ;;
        --out|--json) _files; return ;;
    esac
    if [[ "${words[CURRENT]}" == -* ]]; then
        case "$command" in
@FLAGS@
        esac
        compadd -- ${=flags}
        return
    fi
    case "$command" in
        completions) compadd -- ${=:-"@SHELLS@"} ;;
        packages) compadd -- open clean ;;
        help) compadd -- ${=:-"@COMMANDS@"} ;;
        *) _files -g '*.synd' ;;
    esac
}
compdef _synd synd synd.exe
