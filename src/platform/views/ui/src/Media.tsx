import type { ReactA2uiComponentProps } from "@a2ui/react";
import { type ReactNode, useState } from "react";

/**
 * The basic catalog's `Image`, `Video` and `AudioPlayer`, drawn for a frame that
 * loads nothing from the network.
 *
 * A URL the frame can show without a request is a `data:` URL of the right
 * kind. Anything else gets no element at all, so nothing is requested and
 * nothing broken is drawn: the person sees that the media could not be loaded,
 * with its description when the layout gave one.
 */

type MediaKind = "image" | "video" | "audio";

const NOUN: Record<MediaKind, string> = { image: "Image", video: "Video", audio: "Audio" };

/** `url` when it is a `data:` URL of `kind`, the only media the frame can show. */
export function embeddedMediaUrl(url: unknown, kind: MediaKind): string | undefined {
  if (typeof url !== "string") return undefined;
  const trimmed = url.trim();
  return trimmed.toLowerCase().startsWith(`data:${kind}/`) ? trimmed : undefined;
}

function MediaMissing(props: {
  kind: MediaKind;
  description?: string;
  compact?: boolean;
  mediaRef?: (element: Element | null) => void;
}): ReactNode {
  const message = `${NOUN[props.kind]} could not be loaded`;
  const label = props.description ? `${message}: ${props.description}` : message;
  return (
    <span
      ref={props.mediaRef}
      className={`nb-media-missing${props.compact ? " nb-media-missing-compact" : ""}`}
      role="img"
      aria-label={label}
      title={label}
      data-media-missing={props.kind}
    >
      {props.compact ? "" : label}
    </span>
  );
}

interface ImageProps {
  url?: string;
  description?: string;
  fit?: string;
  variant?: string;
}

const OBJECT_FIT: Record<string, "contain" | "cover" | "fill" | "none" | "scale-down"> = {
  contain: "contain",
  cover: "cover",
  fill: "fill",
  none: "none",
  scaleDown: "scale-down",
};

export function ImageView({
  props,
  accessibilityRef,
}: ReactA2uiComponentProps<ImageProps>): ReactNode {
  const [broken, setBroken] = useState(false);
  const src = embeddedMediaUrl(props.url, "image");
  const variant = props.variant ?? "mediumFeature";
  if (!src || broken) {
    return (
      <MediaMissing
        kind="image"
        description={props.description}
        compact={variant === "icon" || variant === "avatar"}
        mediaRef={accessibilityRef}
      />
    );
  }
  return (
    <img
      ref={accessibilityRef}
      className={`nb-image nb-image-${variant}`}
      src={src}
      alt={props.description ?? ""}
      style={{ objectFit: OBJECT_FIT[props.fit ?? "fill"] ?? "fill" }}
      onError={() => setBroken(true)}
    />
  );
}

interface VideoProps {
  url?: string;
  posterUrl?: string;
}

export function VideoView({
  props,
  accessibilityRef,
}: ReactA2uiComponentProps<VideoProps>): ReactNode {
  const [broken, setBroken] = useState(false);
  const src = embeddedMediaUrl(props.url, "video");
  if (!src || broken) return <MediaMissing kind="video" mediaRef={accessibilityRef} />;
  return (
    // biome-ignore lint/a11y/useMediaCaption: the catalog's Video carries a URL and a poster, and no caption track.
    <video
      ref={accessibilityRef}
      className="nb-video"
      src={src}
      poster={embeddedMediaUrl(props.posterUrl, "image")}
      controls
      onError={() => setBroken(true)}
    />
  );
}

interface AudioProps {
  url?: string;
  description?: string;
}

export function AudioPlayerView({
  props,
  accessibilityRef,
}: ReactA2uiComponentProps<AudioProps>): ReactNode {
  const [broken, setBroken] = useState(false);
  const src = embeddedMediaUrl(props.url, "audio");
  if (!src || broken) {
    return (
      <MediaMissing kind="audio" description={props.description} mediaRef={accessibilityRef} />
    );
  }
  return (
    <span className="nb-audio">
      {props.description ? <span className="nb-audio-description">{props.description}</span> : null}
      {/* biome-ignore lint/a11y/useMediaCaption: the catalog's AudioPlayer carries a URL and a description, and no caption track. */}
      <audio ref={accessibilityRef} src={src} controls onError={() => setBroken(true)} />
    </span>
  );
}
