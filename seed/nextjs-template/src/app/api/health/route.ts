export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    status: "ok",
    id: process.env.APP_ID ?? null,
    env: process.env.APP_ENV ?? null,
    tag: process.env.IMAGE_TAG ?? null,
  });
}
