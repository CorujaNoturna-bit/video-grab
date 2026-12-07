# Video Grabber

O **Video Grabber** é uma extensão para navegador que permite identificar e baixar vídeos e áudios diretamente de páginas da internet.

A ideia do projeto é facilitar o download de conteúdos disponíveis na web, reunindo diferentes formatos e tecnologias em uma única ferramenta.

## Recursos

- **Download de vídeos:** Identifica e permite baixar arquivos em formatos como MP4 e WebM.
- **Suporte a HLS:** Permite baixar vídeos transmitidos em partes (`.m3u8`), reunindo os segmentos em um único arquivo.
- **Áudio e vídeo juntos:** Combina automaticamente faixas de áudio e vídeo em um único MP4 usando FFmpeg.
- **Compatibilidade com plataformas:** Possui suporte a plataformas como TikTok, incluindo tratamento de requisições que retornam erros HTTP 403.
- **Informações do vídeo:** Exibe dados como duração, resolução, formato e tamanho estimado antes do download.
- **Downloads alternativos:** Caso não seja possível combinar o áudio e o vídeo, a extensão salva os arquivos separadamente.
- **YouTube:** captura o vídeo e o áudio que o próprio player entrega (em faixas separadas), junta com FFmpeg e salva um único arquivo. O vídeo é recarregado e toca acelerado (8x, sem som) durante a captura; dá para escolher a qualidade e baixar só um trecho.
- **Baixar só um trecho:** botão "✂ Trecho" com início e fim (m:ss ou h:mm:ss), e botão "Agora" para usar o tempo atual do vídeo.
- **Escolha de destino:** Permite selecionar uma pasta para salvar os downloads ou utilizar a pasta padrão do navegador.

## Limitações

- Não oferece suporte a conteúdos protegidos por DRM.
- Não suporta transmissões ao vivo que não tenham uma lista de reprodução finalizada.
- No YouTube a captura depende da reprodução: a aba precisa ficar aberta até o fim, e anúncios não são gravados (a captura espera eles terminarem). O arquivo costuma vir em AV1/VP9 + Opus; players antigos podem não abrir (o VLC abre).
- O corte é feito sem reencodar, então o início cai no quadro-chave mais próximo (pode variar ~1 s).

**Aviso:** O projeto tem finalidade pessoal e educacional. Ao utilizar a extensão, respeite os direitos autorais e os termos de uso das plataformas.

## Instalação e desenvolvimento

### Pré-requisitos

É necessário ter o Node.js e o npm instalados.

### Instalação

Clone o repositório e instale as dependências:

```bash
npm install
```

### Compilação

Execute o comando abaixo para gerar a versão compilada da extensão:

```bash
npm run build
```