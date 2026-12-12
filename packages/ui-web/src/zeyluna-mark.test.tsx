import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ZeylunaMark } from "./zeyluna-mark.js";

describe("ZeylunaMark", () => {
  it("renders the official symbol decoratively, themed by currentColor", () => {
    const html = renderToStaticMarkup(<ZeylunaMark size={52} />);
    expect(html).toContain('viewBox="0 0 100 100"');
    expect(html).toContain('width="52"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('fill="currentColor"');
    expect(html).toContain('fill="#2E6BFF"');
    expect(html).toContain("M24 26 H66 V36 L39 66");
  });
});
