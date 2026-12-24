# Runs path-test.exe on a key of its own and compares PATH byte for byte. The real PATH is not touched.
param([string]$Program)
$ErrorActionPreference = 'Stop'
$name = 'Software\SyndromInstallerTest'
$ours = 'C:\Users\Анна\AppData\Local\Programs\Syndrom'
$long = (1..120 | ForEach-Object { "C:\Program Files\Some Vendor\Tool number $_\bin" }) -join ';'
$cases = @(
  @('no value', $null, $null, 'add', $ours, 'ExpandString'),
  @('empty', '', 'ExpandString', 'add', $ours, 'ExpandString'),
  @('one', 'C:\a', 'ExpandString', 'add', "C:\a;$ours", 'ExpandString'),
  @('ends with ;', 'C:\a;', 'ExpandString', 'add', "C:\a;$ours", 'ExpandString'),
  @('variables stay', '%USERPROFILE%\bin;C:\a', 'ExpandString', 'add', "%USERPROFILE%\bin;C:\a;$ours", 'ExpandString'),
  @('the type stays', 'C:\a', 'String', 'add', "C:\a;$ours", 'String'),
  @('not twice', "C:\a;$($ours.ToUpper());C:\b", 'ExpandString', 'add', "C:\a;C:\b;$ours", 'ExpandString'),
  @('longer than 1024', $long, 'ExpandString', 'add', "$long;$ours", 'ExpandString'),
  @('empty parts stay', ';C:\a;;C:\b', 'ExpandString', 'add', ";C:\a;;C:\b;$ours", 'ExpandString'),
  @('removed at the end', "$long;$ours", 'ExpandString', 'remove', $long, 'ExpandString'),
  @('removed in front', "$ours;C:\a", 'ExpandString', 'remove', 'C:\a', 'ExpandString'),
  @('removed alone', $ours, 'ExpandString', 'remove', '', 'ExpandString'),
  @('a longer folder stays', "$ours\extra;C:\a", 'ExpandString', 'remove', "$ours\extra;C:\a", 'ExpandString'),
  @('nothing to remove', 'C:\a;C:\b;', 'ExpandString', 'remove', 'C:\a;C:\b;', 'ExpandString')
)
$failed = 0
foreach ($case in $cases) {
  $title, $before, $kind, $do, $after, $kindAfter = $case
  [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($name, $false)
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($name)
  if ($null -ne $before) { $key.SetValue('Path', $before, $kind) }
  $run = Start-Process $Program -ArgumentList "/FOLDER=`"$ours`" /DO=$do" -Wait -PassThru
  $got = $key.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
  $gotKind = if ($null -ne $got) { $key.GetValueKind('Path') } else { 'none' }
  $key.Close()
  $isRight = $run.ExitCode -eq 0 -and $got -ceq $after -and "$gotKind" -eq $kindAfter
  if (-not $isRight) { $failed++; Write-Output "FAIL $title (exit $($run.ExitCode), $gotKind)`n  got  $got`n  want $after" } else { Write-Output "ok   $title" }
}
[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($name, $false)
exit $failed
