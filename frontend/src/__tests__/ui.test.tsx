/**
 * Tests for the shared components/ui layer and the cn helper.
 */
import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { Inbox } from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, Button, EmptyState, IconButton, PageHeader, Spinner, StatusDot } from "@/components/ui";

describe("cn", () => {
  it("keeps a token font size and a token colour together", () => {
    expect(cn("text-title", "text-fg")).toBe("text-title text-fg");
  });

  it("lets a later token override an earlier one in the same group", () => {
    expect(cn("rounded-element", "rounded-full")).toBe("rounded-full");
    expect(cn("text-body", "text-supporting")).toBe("text-supporting");
    expect(cn("duration-state", "duration-enter")).toBe("duration-enter");
  });
});

describe("Button", () => {
  it("defaults to type=button so it never submits a form by accident", () => {
    render(<Button>Save</Button>);
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("type", "button");
  });

  it("is disabled and busy while loading, and does not fire clicks", () => {
    const onClick = jest.fn();
    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("lets className override the variant", () => {
    render(<Button className="bg-danger">Go</Button>);
    const button = screen.getByRole("button", { name: "Go" });
    expect(button).toHaveClass("bg-danger");
    expect(button).not.toHaveClass("bg-accent");
  });
});

describe("IconButton", () => {
  it("uses its label as the accessible name", () => {
    render(<IconButton label="Refresh" icon={<svg />} />);
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveAttribute("title", "Refresh");
  });
});

describe("status components", () => {
  it("renders a Badge with its tone", () => {
    render(<Badge tone="danger">Urgent</Badge>);
    expect(screen.getByText("Urgent")).toHaveClass("text-danger");
  });

  it("gives a StatusDot an accessible label", () => {
    render(<StatusDot tone="warn" label="Due today" />);
    expect(screen.getByRole("img", { name: "Due today" })).toHaveClass("bg-warn");
  });

  it("hides a Spinner from screen readers unless it has a label", () => {
    const { container, rerender } = render(<Spinner />);
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    rerender(<Spinner label="Loading" />);
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
  });
});

describe("layout components", () => {
  it("renders a PageHeader as the page's h1 with actions", () => {
    render(<PageHeader title="Projects" description="Related work" actions={<Button>New</Button>} />);
    expect(screen.getByRole("heading", { level: 1, name: "Projects" })).toBeInTheDocument();
    expect(screen.getByText("Related work")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New" })).toBeInTheDocument();
  });

  it("renders an EmptyState with its action", () => {
    render(
      <EmptyState
        icon={Inbox}
        title="No commitments yet"
        description="Commitments from meetings and emails appear here."
        action={<Button>Scan</Button>}
      />,
    );
    expect(screen.getByText("No commitments yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan" })).toBeInTheDocument();
  });
});
