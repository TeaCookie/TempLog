export default async function handler(
  request: Parameters<(typeof import('express'))>[0] extends never ? never : any,
  response: any,
) {
  console.info('[runtime] Vercel function Node.js version:', process.version);

  const { app } = await import('../server/app.js');
  return app(request, response);
}
