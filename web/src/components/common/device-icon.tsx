import { Laptop, Monitor, Smartphone, Tablet } from "lucide-react";
import type { DeviceKind } from "@/core/types";

const ICONS = {
  desktop: Monitor,
  laptop: Laptop,
  phone: Smartphone,
  tablet: Tablet,
} as const satisfies Record<DeviceKind, typeof Monitor>;

export function DeviceIcon({
  kind,
  className,
}: {
  kind: DeviceKind;
  className?: string;
}) {
  const Icon = ICONS[kind];
  return <Icon className={className} aria-hidden />;
}
