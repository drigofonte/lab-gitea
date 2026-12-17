// Rendered on every request so the values come from the running container,
// not from build time. The same image shows "uat" or "prd" depending on where it runs.
export const dynamic = "force-dynamic";

const MESSAGE = "Hello from the template.";

export default function Home() {
  const rows = [
    ["App", process.env.APP_DISPLAY_NAME ?? "(not set)"],
    ["ID", process.env.APP_ID ?? "(not set)"],
    ["Environment", process.env.APP_ENV ?? "local"],
    ["Image tag", process.env.IMAGE_TAG ?? "dev"],
  ];
  return (
    <main>
      <h1>{process.env.APP_DISPLAY_NAME ?? "App"}</h1>
      <p id="message">{MESSAGE}</p>
      <table>
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th style={{ textAlign: "left", paddingRight: "1.5rem" }}>{k}</th>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
