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
Ao salvar uma tiragem ou alterar seus dados, a aplicação atualiza automaticamente
a cópia no PostgreSQL e usa uma fila para evitar conflitos entre sincronizações.
O nome do consulente também é armazenado na coluna `readings.consulente`, além
dos campos `data`, `hora`, `periodo_valido`, `comentarios_por_trigono` e
`comentarios_por_filtro`. O conteúdo completo também permanece em
`readings.payload` por compatibilidade. Cada casa é armazenada como uma linha
na tabela `reading_houses`, com colunas próprias para os arcanos, baralho
cigano, número e notas.

## Executar a aplicação fora do Docker

Instale as dependências com `npm install`, configure `DATABASE_URL` para apontar
ao PostgreSQL e execute `npm start`. A API de estado fica disponível em
`/api/state` e a verificação de conexão em `/api/health`.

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