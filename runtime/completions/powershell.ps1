# Completion of synd on Tab. In your PowerShell profile:
#   synd completions powershell | Out-String | Invoke-Expression
# Windows PowerShell 5.1 does not ask for a bare `-` or `--`: type a letter after it, then Tab.
Register-ArgumentCompleter -Native -CommandName 'synd', 'synd.exe' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $words = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -lt $cursorPosition } | ForEach-Object { $_.Extent.Text })
    # What follows `--` belongs to the program.
    if ($words -ccontains '--') { return }
    $values = @{
        '--target' = '@TARGETS@'
        '--template' = '@TEMPLATES@'
        '--emit' = 'ir'
        '--diagnostic-format' = 'text json'
    }
    $flags = @{
@FLAGS@
    }
    $found = $null
    if ($words.Count -le 1) { $found = '@COMMANDS@' }
    elseif ($values.ContainsKey($words[-1])) { $found = $values[$words[-1]] }
    elseif ($wordToComplete.StartsWith('-')) { $found = $flags[$words[1]] }
    elseif ($words[1] -eq 'completions') { $found = '@SHELLS@' }
    elseif ($words[1] -eq 'packages') { $found = 'open clean' }
    elseif ($words[1] -eq 'help') { $found = '@COMMANDS@' }
    if ($found) {
        $found.Split(' ') | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
        }
        return
    }
    # Folders and sources; when there are none, PowerShell offers every file. The names are read here and quoted whole:
    # the quoting of PowerShell's own completion is that of cmdlets, not of programs.
    $word = $wordToComplete.TrimStart("'", '"').TrimEnd("'", '"')
    $head = $word.Substring(0, $word.LastIndexOfAny([char[]]'\/') + 1)
    $leaf = $word.Substring($head.Length)
    $folder = if ($head) { $head } else { '.' }
    Get-ChildItem -LiteralPath $folder -ErrorAction SilentlyContinue | Where-Object {
        $_.Name.StartsWith($leaf, [StringComparison]::OrdinalIgnoreCase) -and ($_.PSIsContainer -or $_.Extension -eq '.synd')
    } | ForEach-Object {
        $text = $(if ($head) { $head } else { '.\' }) + $_.Name
        if ($wordToComplete -match '^[''"]' -or $text -notmatch '^[\w.\\/:-]+$') {
            $text = "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($text) + "'"
        }
        $kind = if ($_.PSIsContainer) { 'ProviderContainer' } else { 'ProviderItem' }
        [System.Management.Automation.CompletionResult]::new($text, $_.Name, $kind, $_.FullName)
    }
}
