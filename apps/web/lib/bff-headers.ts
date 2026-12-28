/**
 * Headers the BFF adds so services/api can rate-limit the real visitor. Vercel
 * overwrites x-real-ip; services/api believes the IP only with the secret.
 */
export function bffClientHeaders(request: Request): Record<string, string> {
  const secret = process.env.BFF_PROXY_SECRET;
  const ip = request.headers.get("x-real-ip");
  return secret && ip ? { "x-bff-proxy-secret": secret, "x-bff-client-ip": ip } : {};
}
