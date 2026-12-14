# Usuwa z udostepnianych folderow Docker Desktop wpisy z Temp (przyczyna braku startu 12.12). Robi kopie pliku.
$p = "$env:APPDATA\Docker\settings-store.json"
$j = Get-Content $p -Raw | ConvertFrom-Json
$old = @($j.FilesharingDirectories)
$keep = @($old | Where-Object { $_ -notmatch '\\AppData\\Local\\Temp\\' })
"missing kept: " + (@($keep | Where-Object { -not (Test-Path -LiteralPath $_) }) -join ' | ')
Copy-Item $p "$p.bak-20261212"
$j.FilesharingDirectories = $keep
[IO.File]::WriteAllText($p, ($j | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
$n = @((Get-Content $p -Raw | ConvertFrom-Json).FilesharingDirectories)
"shares $($old.Count) -> $($n.Count), temp left: $(@($n -match '\\AppData\\Local\\Temp\\').Count), AutoStart=$($j.AutoStart)"
