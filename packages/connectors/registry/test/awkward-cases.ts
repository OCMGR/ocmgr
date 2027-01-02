import calendly from '../../../pieces/host/test/awkward-cases/calendly.js';
import hubspot from '../../../pieces/host/test/awkward-cases/hubspot.js';
import posthog from '../../../pieces/host/test/awkward-cases/posthog.js';
import reddit from '../../../pieces/host/test/awkward-cases/reddit.js';
import typeform from '../../../pieces/host/test/awkward-cases/typeform.js';
import youtube from '../../../pieces/host/test/awkward-cases/youtube.js';
import zoom from '../../../pieces/host/test/awkward-cases/zoom.js';
import bettermode from '../../bettermode/test/awkward-case.js';
import bevy from '../../bevy/test/awkward-case.js';
import circle from '../../circle/test/awkward-case.js';
import csv from '../../csv/test/awkward-case.js';
import dev from '../../dev/test/awkward-case.js';
import discord from '../../discord/test/awkward-case.js';
import discourse from '../../discourse/test/awkward-case.js';
import flarum from '../../flarum/test/awkward-case.js';
import gainsightcc from '../../gainsight-cc/test/awkward-case.js';
import generic from '../../generic/test/awkward-case.js';
import github from '../../github/test/awkward-case.js';
import gradual from '../../gradual/test/awkward-case.js';
import luma from '../../luma/test/awkward-case.js';
import meetup from '../../meetup/test/awkward-case.js';
import slack from '../../slack/test/awkward-case.js';
import stackoverflow from '../../stackoverflow/test/awkward-case.js';
import vanilla from '../../vanilla/test/awkward-case.js';
import verint from '../../verint/test/awkward-case.js';
import type { Case } from './awkward.js';
import registry from './awkward-case.js';

/** One entry per connector that imports, shared by every suite that walks them all. */
export const cases: Case[] = [
  registry,
  bettermode,
  bevy,
  circle,
  csv,
  dev,
  discord,
  discourse,
  flarum,
  gainsightcc,
  generic,
  github,
  gradual,
  luma,
  meetup,
  slack,
  stackoverflow,
  vanilla,
  verint,
  calendly,
  hubspot,
  posthog,
  reddit,
  typeform,
  youtube,
  zoom,
].flat();
