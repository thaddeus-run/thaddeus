import { IconSignIn as SignIn, IconSignOut as SignOut } from '@pierre/icons';
import {
  IconAgent as Agent,
  IconCheck as Check,
  IconChevron as Chevron,
  IconCopy as Copy,
  IconDiffSplit as DiffSplit,
  IconDiffStacked as DiffStacked,
  IconHome as Home,
  IconArrowTrayDown,
  IconBarChart,
  IconBarChartFill,
  IconBrandGithub,
  IconBuildingBadgePlus,
  IconColorModeDark,
  IconColorModeLight,
  IconEnvelope,
  IconFileCodeDuo,
  IconFolderCode,
  IconFolderCodeDuo,
  IconGear,
  IconGlobe,
  IconGlobeFill,
  IconHomeFill,
  IconKeyDuo,
  IconTriangleBangDuo,
  IconKey as Key,
  IconLink as Link,
  IconLock as Lock,
  IconMenu as Menu,
  IconX as X,
} from '@pierre/icons/beta';
import { createElement, type ReactNode } from 'react';

// The hub's icons, all from Pierre's set (@pierre/icons, Apache-2.0), named
// here once so a page asks for what an icon means and one file decides which
// drawing that is. Most come from the set's v2 collection, whose two-tone
// "Duo" drawings carry one colour at two strengths; the stable collection
// has the two for signing in and out, which the v2 one lacks.
//
// A v2 icon is drawn at 12, 16 or 24 pixels and nothing between: it holds one
// drawing per size, so `size` must be one of those three. It takes its colour
// from `color`, not from a class: the drawing sets its own `color` style, so
// a text-colour class on it does nothing.

// Every icon here stands beside words, or inside a button that has a name,
// so a screen reader skips it.
function quiet<P extends object>(
  Icon: (props: P) => ReactNode
): (props: P) => ReactNode {
  return (props) => createElement(Icon, { 'aria-hidden': true, ...props });
}

export const IconAgent = quiet(Agent);
export const IconCaution = quiet(IconTriangleBangDuo);
export const IconCheck = quiet(Check);
export const IconChevron = quiet(Chevron);
export const IconCopy = quiet(Copy);
export const IconDiffSplit = quiet(DiffSplit);
export const IconDiffStacked = quiet(DiffStacked);
export const IconDownload = quiet(IconArrowTrayDown);
export const IconEmail = quiet(IconEnvelope);
export const IconFile = quiet(IconFileCodeDuo);
export const IconGithub = quiet(IconBrandGithub);
export const IconHome = quiet(Home);
export const IconHomeOn = quiet(IconHomeFill);
export const IconKey = quiet(IconKeyDuo);
export const IconLink = quiet(Link);
export const IconLock = quiet(Lock);
export const IconMachines = quiet(Key);
export const IconMachinesOn = quiet(IconKeyDuo);
export const IconMenu = quiet(Menu);
export const IconOrgNew = quiet(IconBuildingBadgePlus);
export const IconPublic = quiet(IconGlobe);
export const IconRepo = quiet(IconFolderCode);
export const IconRepoOn = quiet(IconFolderCodeDuo);
export const IconSessions = quiet(IconGlobe);
export const IconSessionsOn = quiet(IconGlobeFill);
export const IconSettings = quiet(IconGear);
export const IconSignIn = quiet(SignIn);
export const IconSignOut = quiet(SignOut);
export const IconUsage = quiet(IconBarChart);
export const IconUsageOn = quiet(IconBarChartFill);
export const IconThemeDark = quiet(IconColorModeDark);
export const IconThemeLight = quiet(IconColorModeLight);
export const IconX = quiet(X);
