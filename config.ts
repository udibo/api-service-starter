import { httpUrl, requiredEnv, tenantIssuer } from "./env.ts";

const resource = httpUrl("API_RESOURCE_URL");
if (resource.pathname !== "/reports") {
  throw new Error("API_RESOURCE_URL must end in /reports.");
}

export const UDIBO_ISSUER: string = tenantIssuer();
export const API_RESOURCE_URL: string = resource.href;
export const API_ORGANIZATION_ID: string = requiredEnv("API_ORGANIZATION_ID");
export const API_ORIGIN: string = resource.origin;
export const API_HOST: string = resource.host;
