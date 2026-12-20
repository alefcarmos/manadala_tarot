# Mandala Astrológica

Aplicação de página única com persistência das tiragens em PostgreSQL.

## Executar com Docker

1. Copie `.env.example` para `.env` e defina uma senha para o PostgreSQL.
2. Na raiz do projeto, execute:

   ```sh
   docker compose up --build
   ```

3. Abra `http://localhost:3000`.

O serviço `app` serve a interface e a API; o serviço `db` executa o PostgreSQL.
Os dados ficam no volume Docker `postgres_data`, preservado ao parar os
containers. A aplicação cria as tabelas necessárias ao iniciar.

Ao conectar-se ao banco local pela primeira vez, a aplicação migra as tiragens
já salvas no navegador. O navegador também mantém uma cópia local para permitir
o uso se o banco estiver temporariamente indisponível. Ao conectar-se a um banco
remoto, usa uma cópia separada e não mistura automaticamente os dados locais
antigos.
As alterações feitas nos campos permanecem pendentes até clicar em `Salvar
Tiragem`; então a aplicação atualiza a cópia no PostgreSQL e usa uma fila para
evitar conflitos entre sincronizações. Se houver alterações pendentes ao sair
da página, o navegador avisa antes de descartá-las.
Os salvamentos atualizam as tiragens enviadas sem apagar registros omitidos por
uma cópia desatualizada do navegador; a exclusão explícita remove somente a
tiragem selecionada do banco conectado. Os botões `Salvas` e `Histórico`
atualizam a lista a partir das tiragens existentes no PostgreSQL ao serem abertos.
O nome do consulente também é armazenado na coluna `readings.consulente`, além
dos campos `data`, `hora`, `periodo_valido`, `comentarios_por_trigono` e
`comentarios_por_filtro`. O conteúdo completo também permanece em
`readings.payload` por compatibilidade. Cada casa é armazenada como uma linha
na tabela `reading_houses`, com colunas próprias para os arcanos, baralho
cigano, número e notas.

## Sincronizar Neon para o PostgreSQL local

O worker `sync:local` copia os dados do Neon para o PostgreSQL em loopback a
cada 5 minutos (e faz uma sincronização ao iniciar). Configure `DATABASE_URL`
para o Neon e `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` e
`POSTGRES_PORT` para o banco local; então mantenha `npm run sync:local` em
execução em um terminal separado. O computador e os dois bancos precisam estar
ligados/acessíveis.

A sincronização é unidirecional: o Neon atualiza registros com o mesmo ID e os
que existirem somente no banco local são preservados. Após cada versão de uma
tiragem ser copiada com sucesso, o Neon mantém essa versão por 30 dias e depois
remove a tiragem e suas casas do banco remoto; alterações posteriores reiniciam
o prazo quando forem sincronizadas. A cópia local não é apagada. Uma exclusão
feita apenas no banco local não volta para o Neon, e alterações feitas apenas no
banco local não são enviadas ao Neon. O worker aceita somente um destino local
(`localhost`/loopback).

## Executar a aplicação fora do Docker

Instale as dependências com `npm install`, configure `POSTGRES_DB`,
`POSTGRES_USER`, `POSTGRES_PASSWORD` e `POSTGRES_PORT` para o PostgreSQL local e
execute `npm start`. Fora de produção, a aplicação usa somente esse banco local
e ignora `DATABASE_URL`; portanto, as alterações feitas em `localhost` não
escrevem nem apagam dados no Neon. Em produção, o Render usa `DATABASE_URL` do
Neon. A API de estado fica disponível em `/api/state` e a verificação de conexão
em `/api/health`.

## Hospedar no Render

O arquivo `render.yaml` configura o serviço Node no plano Free, na região Ohio,
com verificação de saúde e autenticação HTTP Basic. Para publicar:

1. Envie o repositório ao GitHub e, no Render, crie um Blueprint conectado a
   `alefcarmos/manadala_tarot`.
2. Quando solicitado, informe `DATABASE_URL` usando a connection string do
   Neon. Não a coloque no repositório.
3. O Render gera `APP_PASSWORD` como segredo. O usuário para entrar é `mandala`;
   consulte a senha gerada nas variáveis do serviço.
4. Após o deploy, abra a URL pública do serviço. O navegador pedirá usuário e
   senha. O plano Free pode suspender o serviço após inatividade.