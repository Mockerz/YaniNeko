# YaniNeko — LefferzinBypass

Plugin para Discord com Vencord que utiliza a Proton VPN para criar uma rota alternativa de conexão, sem afetar os outros aplicativos do computador.

## Instalação

1. Baixe o [BypassDiscord.bat da versão mais recente](https://github.com/Mockerz/YaniNeko/releases/latest/download/BypassDiscord.bat) ou o [instalador EXE](https://github.com/Mockerz/YaniNeko/releases/latest/download/YaniNeko-Installer.exe).
2. Abra o arquivo na mesma conta do Windows em que o Discord está instalado.
3. Aguarde a instalação terminar.
4. Abra o Discord e acesse **Configurações → Vencord → Plugins**.
5. Procure por **LefferzinBypass** e ative o plugin.

## Tutorial em vídeo

Prefere acompanhar a instalação passo a passo?

**[▶ Assistir ao tutorial no YouTube](https://www.youtube.com/watch?v=W8dJV1NVDHQ)**

## Como usar

1. Abra as configurações do **LefferzinBypass**.
2. Entre com sua conta Proton VPN. Não tem conta? [Crie uma grátis aqui](https://account.protonvpn.com/pt-br/signup).
3. Informe o código de verificação (2FA), caso seja solicitado.
4. Clique em **Logar**.

**Pronto!** A VPN liga sozinha em alguns segundos.

O plugin testa cada rota antes de colocar o Discord nela e, se uma rota não funcionar, troca sozinho por outra. Se nenhuma funcionar no momento, o Discord continua normal sem VPN e o plugin tenta de novo mais tarde.

**Otimizar rotas** é opcional: use apenas se quiser procurar uma conexão mais rápida.

## Atualizações automáticas

O plugin verifica automaticamente se existem novas atualizações.

Quando uma atualização estiver disponível, ela será instalada e o Discord reiniciará automaticamente.

Não é necessário baixar ou instalar o plugin novamente para receber atualizações normais.

## Solução de problemas

**O plugin não aparece no Discord?**

Feche completamente o Discord e abra novamente. Se necessário, execute o instalador outra vez.

**Não consigo entrar na Proton VPN.**

Verifique seu usuário, senha e código de autenticação.

**O bypass não está funcionando.**

Abra as configurações do plugin e clique em **Ativar bypass**.

**A conexão está lenta ou com ping alto.**

Utilize **Otimizar rotas** para procurar uma conexão melhor.

**O Discord ficou preso em "Checking for updates"?**

Feche completamente o Discord, inclusive pela bandeja do Windows, e abra novamente.

**O Discord fica preso em "Starting..." após uma atualização?**

Na pasta desta versão do projeto, abra o Prompt de Comando e execute `py instalar_yanineko.py` na mesma conta do Windows em que o Discord está instalado. O instalador atualiza o Vencord, recompila o plugin e reaplica o patch no Discord Stable. Não o execute como Administrador.

**Onde encontro os logs?**

Os logs de instalação ficam em:

`%LOCALAPPDATA%\LefferzinBypass\logs`

## Suporte

Está com problemas, encontrou algum erro ou precisa de ajuda?

Entre no nosso servidor do Discord para receber suporte.

**[Entrar no servidor de suporte do Discord](https://discord.gg/WX8AnmAp44)**

Caso encontre algum erro, envie os logs correspondentes para facilitar a identificação do problema.
