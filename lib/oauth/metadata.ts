import type { Config } from "@/lib/config";
import { CORS, json } from "./http";

export function resourceUrl(cfg: Config): string {
  return `${cfg.publicUrl}/mcp`;
}

const PUBLIC_CACHE = { "Cache-Control": "public, max-age=300" };

export function protectedResourceMetadata(cfg: Config): Response {
  return json(
    {
      resource: resourceUrl(cfg),
      authorization_servers: [cfg.publicUrl],
      bearer_methods_supported: ["header"],
      resource_name: "Genesys Cloud MCP",
    },
    200,
    { ...CORS, ...PUBLIC_CACHE },
  );
}

export function authorizationServerMetadata(cfg: Config): Response {
  return json(
    {
      issuer: cfg.publicUrl,
      authorization_endpoint: `${cfg.publicUrl}/oauth/authorize`,
      token_endpoint: `${cfg.publicUrl}/oauth/token`,
      registration_endpoint: `${cfg.publicUrl}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    },
    200,
    { ...CORS, ...PUBLIC_CACHE },
  );
}
