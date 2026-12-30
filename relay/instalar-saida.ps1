# Instala a saída pelo Brasil da busca na SEF (ver saida.mjs). Não precisa ser administrador.
# Rode pelo instalar-saida.cmd, com os três arquivos na mesma pasta.
$ErrorActionPreference = 'Stop'
$pasta = Join-Path $env:LOCALAPPDATA 'SefSaida'
$tarefa = 'Busca SEF - saida pelo Brasil'

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$versao = 0
if ($node) { $versao = [int]((& $node --version) -replace '^v(\d+)\..*$', '$1') }
if ($versao -lt 22) {
  Write-Host 'Falta o Node 22 ou mais novo. Instale a versão LTS em https://nodejs.org e rode este instalador de novo.' -ForegroundColor Yellow
  exit 1
}

New-Item -ItemType Directory -Force $pasta | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'saida.mjs') $pasta -Force

# O token nasce aqui e só o usuário deste computador lê o arquivo.
$arquivo = Join-Path $pasta 'token.txt'
if (-not (Test-Path $arquivo)) {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  [IO.File]::WriteAllText($arquivo, (($bytes | ForEach-Object { $_.ToString('x2') }) -join ''))
  & icacls.exe $arquivo /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null
}

# Liga com o Windows e, a cada 5 minutos, confere se está rodando (se já estiver, não abre outro).
$acao = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$pasta\saida.mjs`"" -WorkingDirectory $pasta
$aoEntrar = New-ScheduledTaskTrigger -AtLogOn -User "$($env:USERDOMAIN)\$($env:USERNAME)"
$conferir = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$opcoes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
if (Get-ScheduledTask -TaskName $tarefa -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $tarefa }
Register-ScheduledTask -TaskName $tarefa -Action $acao -Trigger @($aoEntrar, $conferir) -Settings $opcoes -Force | Out-Null
Start-ScheduledTask -TaskName $tarefa

Set-Clipboard -Value ([IO.File]::ReadAllText($arquivo))
Write-Host 'Pronto. O programa já está rodando e liga sozinho com o Windows.' -ForegroundColor Green
Write-Host 'O token já está copiado. No Portainer, crie o Secret sef_relay_saida e cole com Ctrl+V.'
Write-Host 'Não mande o token no chat nem no WhatsApp.'
Write-Host "Registro do que acontece em $pasta\saida.log"
