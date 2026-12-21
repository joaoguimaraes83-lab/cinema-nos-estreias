# Cinema NOS Estreias

Addon de catálogo Stremio/Nuvio/Arvio com os filmes em cartaz nos Cinemas NOS.
Lê cinemas.nos.pt/filmes e as páginas de cada filme, com cache de 6 horas:
quando a NOS atualiza cartazes/filmes, o catálogo atualiza sozinho.

Catálogos: `cinema-nos-cartaz` (em cartaz) e `cinema-nos-estreias`
(estreias dos últimos 45 dias).

Variável opcional no alojamento: `TMDB_API_KEY` (chave gratuita do TMDB,
só no painel do Render, nunca em ficheiros). Com ela, os títulos são
mapeados para IDs IMDb, para os addons de fontes/legendas encontrarem o filme.
Sem ela, os itens usam `nos:<id>` e abrem a ficha, mas sem fontes.

Instalar: colar o URL `/manifest.json` nos Addons do Nuvio/Arvio/Stremio.
