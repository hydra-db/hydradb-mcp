# Glama server listing: claim and fix (one-time, human)

Listing: https://glama.ai/mcp/servers/{{repoSlug}}

1. An org owner adds `glama.json` to the repo root naming the maintainers' GitHub usernames.
2. A hydra-db member with admin rights on the repo signs in to Glama with GitHub and clicks **Claim**.
3. Under Admin > Listing set display name `{{title}}` and description:
   {{description}}
4. Under Admin > Dockerfile set env vars: required HYDRADB_API_KEY, HYDRADB_DATABASE; optional HYDRADB_COLLECTION. Ask Glama to re-inspect.
5. Add the README badge (also the backlink punkpeye/awesome-mcp-servers requires):
   [![{{repoSlug}} MCP server](https://glama.ai/mcp/servers/{{repoSlug}}/badges/score.svg)](https://glama.ai/mcp/servers/{{repoSlug}})
