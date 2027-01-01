import { createContext, useContext, type ComponentProps } from "react";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import type { LinkSource } from "@/lib/project-link";

export const ProjectLinkContext = createContext<(href: string, source?: LinkSource) => void>(() => {});

// Keep react-markdown's protocol filtering. Local paths are handled only by the app.
export const projectUrlTransform: UrlTransform = (url, key) => {
  if (key === "href" && /^(file:\/\/\/|sandbox:\/|[a-z]:[\\/])/i.test(url)) {
    return "/" + url.replace(/^(file:\/\/\/|sandbox:\/)/i, "");
  }
  return defaultUrlTransform(url);
};

export function ProjectLink({ href, children, title, source, beforeOpen }: ComponentProps<"a"> & { source?: LinkSource; beforeOpen?: () => boolean | Promise<boolean> }) {
  const open = useContext(ProjectLinkContext);
  if (!href) return <>{children}</>;
  if (href.startsWith(window.location.origin + "/")) href = href.slice(window.location.origin.length);
  if (href.startsWith("/#/")) href = href.slice(1);
  if (/^#\/memory\/(project|workspace|environment)\//.test(href)) href = href.slice(1);
  if (/^(?:[a-z][\w+.-]*:|\/\/|#\/|\/api\/)/i.test(href)) return <a href={href} title={title}>{children}</a>;
  return (
    <a href={href} title={title} onPointerDown={event => event.stopPropagation()} onClick={async event => {
      event.preventDefault();
      event.stopPropagation();
      if (href.startsWith("#")) document.getElementById(href.slice(1))?.scrollIntoView();
      else if (!beforeOpen || await beforeOpen()) open(href, source);
    }}>{children}</a>
  );
}
