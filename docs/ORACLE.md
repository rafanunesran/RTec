# Servidor de video gratis na Oracle Cloud (passo a passo)

Serve para o video tocar no navegador (inclusive iPhone) sem o limite da Vercel.
Plano **Always Free** da Oracle: ~10 TB de trafego por mes, sem custo.

## 1. Criar a maquina Ubuntu
1. Entre em https://cloud.oracle.com
2. Menu **☰** (canto superior esquerdo) → **Compute** → **Instances** → botao **Create instance**.
3. **Name**: `rtec-video`
4. Secao **Image and shape** → **Edit**:
   - **Change image** → **Ubuntu** → **Canonical Ubuntu 24.04** → **Select image**
   - **Change shape** → **Ampere** → **VM.Standard.A1.Flex** (1 OCPU, 6 GB) → **Select shape**
     (se aparecer *Out of capacity*: **AMD** → **VM.Standard.E2.1.Micro**)
5. Secao **Networking**: deixe o padrao e confirme **Automatically assign public IPv4 address** ligado.
6. Secao **Add SSH keys**: **Generate a key pair for me** → **Save private key** (guarde o arquivo `.key`).
7. **Create**. Espere ficar verde (**RUNNING**) e anote o **Public IP address**.

## 2. Liberar as portas 80 e 443
1. Na pagina da maquina, em **Primary VNIC**, clique no link da **Subnet**.
2. Aba **Security** (ou **Security Lists**) → **Default Security List for ...**
3. **Add Ingress Rules**:
   - Source CIDR: `0.0.0.0/0`
   - IP Protocol: `TCP`
   - Destination Port Range: `80,443`
4. **Add Ingress Rules** para salvar.

## 3. Entrar na maquina
Windows (PowerShell), trocando o arquivo e o IP:
```powershell
ssh -i "$HOME\Downloads\ssh-key-AAAA-MM-DD.key" ubuntu@SEU_IP
```
Se reclamar de permissao do arquivo:
```powershell
icacls "$HOME\Downloads\ssh-key-AAAA-MM-DD.key" /inheritance:r /grant:r "$($env:USERNAME):R"
```
Mac/Linux: `chmod 600 arquivo.key` e o mesmo `ssh -i arquivo.key ubuntu@SEU_IP`.
Celular: app **Termius** (importe o arquivo `.key`, usuario `ubuntu`).

## 4. Instalar (um comando)
Dentro da maquina (`ubuntu@rtec-video:~$`):
```bash
curl -fsSL https://raw.githubusercontent.com/rafanunesran/RTec/main/public/proxy/install.sh | sudo bash -s -- SEU_PROXY_SECRET
```
Ao final aparece **PRONTO!** e um endereco `https://IP-COM-TRACOS.sslip.io`.

## 5. Ligar na Vercel
Projeto → **Settings** → **Environment Variables**:
- `STREAM_PROXY_URL` = endereco mostrado pelo instalador
- `PROXY_SECRET` = o mesmo segredo usado no comando
Depois **Deployments** → **⋯** → **Redeploy**.

## Atualizacao automatica (recomendado)
Rode uma vez dentro da maquina e nunca mais precisa entrar para atualizar:
```bash
curl -fsSL https://raw.githubusercontent.com/rafanunesran/RTec/main/public/proxy/autoupdate.sh | sudo bash -s -- install
```
A cada 15 min o servidor confere o GitHub. Se o `server.mjs` mudou, instala o que faltar (`packages.txt`, ex: ffmpeg),
espera ninguem estar assistindo pelo servidor (no maximo 45 min; de madrugada aplica direto), reinicia e, se nao
responder, volta a versao anterior. O proprio script tambem se atualiza.
Ver a situacao: `sudo rtec-update status` · atualizar na hora: `sudo rtec-update now`
Maquinas novas (install.sh) ja vem com isso ligado.

## Atualizar o servidor (ex: som dos canais Dolby/AC-3)
Dentro da maquina, um comando (nao precisa do segredo):
```bash
sudo apt-get install -y ffmpeg && sudo curl -fsSL https://raw.githubusercontent.com/rafanunesran/RTec/main/public/proxy/server.mjs -o /opt/rtec-proxy/server.mjs && sudo systemctl restart rtec-proxy
```
Com o ffmpeg, canais que chegam mudos no navegador (audio Dolby AC-3) tocam com o audio convertido para AAC.
Limite de conversoes ao mesmo tempo: `MAX_AAC` em `/etc/rtec-proxy.env` (padrao 8).

Tambem com o ffmpeg: **legendas de dentro do arquivo** (MKV/MP4 legendado). O navegador nao mostra essas
legendas; o reprodutor pede ao servidor (`/api/player/subs`) a lista de legendas de texto do arquivo e, ao ligar
uma, o ffmpeg tira so o texto em WebVTT a partir do ponto atual (uma conexao a mais no fornecedor enquanto le).
Titulo legendado liga sozinho a legenda em portugues. Limite de leituras ao mesmo tempo: `MAX_SUBS` (padrao 6).

**Economizar dados** (player > Configuracoes): filme/episodio convertido na hora pelo ffmpeg para no maximo 720p
(H.264 ~1,8 Mbit/s + AAC, menos de 1 GB por hora) em HLS (`/api/player/lite`), com pedacos de 6 s convertidos sob
demanda (pular na barra de tempo recomeca a conversao dali). Pesa no processador: no maximo `MAX_LITE` videos ao
mesmo tempo (padrao 3); sem vaga, o reprodutor toca o original e avisa. Pedacos ficam em /tmp/rtec-lite.

O mesmo comando liga o **Pular intro** e o **Proximo EP nos creditos**: na primeira vez que alguem assiste um
episodio, o servidor compara o audio do comeco e do fim com o episodio vizinho (um de cada vez, com o ffmpeg) e
acha a abertura e os creditos. O resultado fica guardado no banco e vale para todos os clientes. Se depois dos
creditos ainda tiver mais de 20 s diferentes (cena pos-creditos), o botao Proximo EP so aparece no fim.
Fila maxima de analises: `MAX_MARK_JOBS` (padrao 30). Sem atualizar o servidor, so a base publica TheIntroDB e usada.

## Manter a maquina ativa (vigia)
A Oracle recolhe maquinas gratis que passam 7 dias com CPU abaixo de 20% (95o percentil, ou seja, ~8,4 h/semana acima de 20% ja basta).
O instalador liga um **vigia**: anota o uso a cada 10 min e, toda madrugada (02:00 de Brasilia), se nos ultimos 3 dias
menos de 8% do tempo passou de 20%, roda um teste leve de 3 h (~30% de CPU, prioridade minima).

Em maquinas instaladas antes, rode uma vez dentro da maquina:
```bash
curl -fsSL https://raw.githubusercontent.com/rafanunesran/RTec/main/public/proxy/guard.sh | sudo bash -s -- install
```
Ver a situacao: `sudo rtec-guard status`

## Problemas
- Sem "PRONTO!": confira o passo 2 e rode `sudo systemctl restart caddy`.
- Ver se esta rodando: `sudo systemctl status rtec-proxy` (deve mostrar *active (running)*).
- Logs do servidor de video: `sudo journalctl -u rtec-proxy -f`
