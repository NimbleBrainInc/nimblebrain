import { afterEach, describe, expect, it } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionProvider, useSession, useSetSessionName } from "../context/SessionContext";

afterEach(cleanup);

const sessionFor = (id: string, displayName: string) => ({
  authenticated: true,
  user: { id, email: `${id}@example.com`, displayName },
});

function Probe() {
  const setName = useSetSessionName();
  return (
    <button type="button" onClick={() => setName("New")}>
      {useSession()?.user?.displayName}
    </button>
  );
}

describe("a saved display name", () => {
  it("replaces the session's name, for that person only", () => {
    const view = (id: string, name: string) => (
      <SessionProvider session={sessionFor(id, name)}>
        <Probe />
      </SessionProvider>
    );
    const { rerender } = render(view("a", "Old"));
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("button").textContent).toBe("New");

    rerender(view("b", "Other"));
    expect(screen.getByRole("button").textContent).toBe("Other");
  });
});
