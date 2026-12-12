import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useShell } from '../../shell/ShellContext';
import {
  queryLibrary,
  getLibraryShelves,
  getLibrarySections,
  getLibrarySong,
  getLibrarySongPosition,
  getLibraryRandomSong,
  setFavorite as apiSetFavorite,
  getSongDifficulty,
  loadSongDetails,
  getMediaUrlSync,
  listenStoreCovers,
  listenStoreSourcesChanged,
  previewStop,
  storePreviewPlay,
  storeSearch,
  storeSources,
  eventActive,
  type LibrarySection,
  type SongSummary,
  type SongDetail,
} from '../../services/api';
import { events } from '../../ipc/bindings';
import { useAudioPreview } from '../../hooks/useAudioPreview';
import { useSettings } from '../../hooks/useSettings';
import { createSource } from '../../lib/source';
import { DOWNLOADS_SHELF, LibraryView, type LibraryViewData } from './LibraryView';
import type { LaneNote } from './PreviewLane';
import type { DownloadJob as ViewDownloadJob, StoreSong as ViewStoreSong } from '../viewTypes';
import type { StoreSong } from '../../ipc/bindings';
import { downloadsCancel, downloadsRemove, downloadsRetry, downloadsStart, useDownloads } from '../../shell/downloads';
import type { ScreenSlots } from '../../design-system/encore';
import { SORT_STOPS } from './libraryGrid';

/*
 * The Library container. It loads the shelves, sections and songs, listens to scan events,
 * follows the downloads store, plays previews, opens Get Ready, goes Back to the main menu, and renders LibraryView with what it has.
 * The View owns focus, scroll and input; this file owns everything that touches data and the app.
 */

const DEFAULT_SHELVES = ['All songs', 'Favorites', 'Recently played', 'New', 'Duets', 'Never sung'];

const SHELF_TO_ID: Record<string, string> = {
  'All songs': 'all',
  Favorites: 'favorites',
  'Recently played': 'recent',
  New: 'new',
  Duets: 'duets',
  'Never sung': 'never_sung',
  [DOWNLOADS_SHELF]: 'downloads',
};

/** How long a song that just came in keeps its closing ring and brightening cover. */
const FRESH_MS = 1200;

const SORT_TO_ID: Record<string, string> = {
  Relevance: 'relevance',
  'Title A–Z': 'title',
  'Artist A–Z': 'artist',
  'Newest first': 'year_desc',
  'Oldest first': 'year_asc',
  'Recently added': 'added',
  'Last played': 'last_played',
};

const PAGE_SIZE = 100;
/** Search asks the song sources once the query has rested this long. */
const SOURCE_DEBOUNCE_MS = 250;
/** Empty pages (every song on them already yours) skipped in a row before giving up on a page. */
const MAX_EMPTY_PAGES = 20;
/** How long focus rests on a source song before its preview starts, as in Get Songs. */
const PREVIEW_DEBOUNCE_MS = 150;

interface LibrarySessionMemory {
  activeShelf: string;
  activeSort: string;
  focusedSongId: string | null;
  focusedIndex: number;
  focusedCol: number;
  scrollOffset: number;
  lastSungSongId: string | null;
}

/** Kept for the session across Settings, Get Ready and Results. Resets on launch. */
const sessionMemory: LibrarySessionMemory = {
  activeShelf: 'All songs',
  activeSort: 'Relevance',
  focusedSongId: null,
  focusedIndex: 0,
  focusedCol: 0,
  scrollOffset: 0,
  lastSungSongId: null,
};

interface FocusState {
  index: number;
  col: number;
  scrollOffset: number;
}

/** `frame` and `active` come from the song stage (SongStageScreen), which draws Library and Get Ready as one screen. */
export function LibraryScreen({ frame, active }: { frame?: ScreenSlots; active?: boolean } = {}) {
  const { openGetReady, openTab, addToast, route } = useShell();
  const { settings } = useSettings();

  // The event running now, for the chip; read again each time the library comes back (a round may have joined it).
  const [runningEvent, setRunningEvent] = useState<{ id: string; name: string; rounds: number } | null>(null);
  useEffect(() => {
    if (route.screen !== 'library') return;
    eventActive()
      .then(setRunningEvent)
      .catch(() => setRunningEvent(null));
  }, [route.screen]);

  // The app-wide downloads store (shell/downloads.ts): the tiles' rings, the chip and the Downloads shelf.
  const jobs = useDownloads();
  const hasDownloads = jobs.some((j) => j.state !== 'done');
  const routeShelf = route.screen === 'library' ? route.shelf : undefined;

  const [shelfCounts, setShelfCounts] = useState<Record<string, number>>({});
  const [activeShelf, setActiveShelf] = useState<string>(() =>
    routeShelf === 'downloads' && hasDownloads ? DOWNLOADS_SHELF : sessionMemory.activeShelf
  );

  // The route asks for Downloads (the failed-download toast): open it.
  useEffect(() => {
    if (routeShelf === 'downloads') setActiveShelf(DOWNLOADS_SHELF);
  }, [routeShelf, route]);
  // Downloads emptied: back to All songs.
  useEffect(() => {
    if (activeShelf === DOWNLOADS_SHELF && !hasDownloads) setActiveShelf('All songs');
  }, [activeShelf, hasDownloads]);

  const visibleShelves = useMemo(() => {
    const base =
      Object.keys(shelfCounts).length === 0
        ? DEFAULT_SHELVES
        : DEFAULT_SHELVES.filter(
            (s) => s === 'All songs' || s === 'Favorites' || s === activeShelf || (shelfCounts[s] ?? 0) > 0
          );
    // Downloads is last, while anything waits, comes in or failed.
    return hasDownloads ? [...base, DOWNLOADS_SHELF] : base;
  }, [activeShelf, shelfCounts, hasDownloads]);

  const availableSorts = useMemo(() => {
    if (activeShelf === 'Recently played') {
      return ['Last played', ...SORT_STOPS];
    }
    return SORT_STOPS;
  }, [activeShelf]);

  const [activeSortIndex, setActiveSortIndex] = useState<number>(() => {
    const idx = availableSorts.indexOf(sessionMemory.activeSort);
    return idx >= 0 ? idx : 0;
  });

  const currentSort = availableSorts[activeSortIndex % availableSorts.length] || 'Relevance';
  // Downloads has its own order (coming in, then failed) and no sort.
  const isSectioned = activeShelf !== DOWNLOADS_SHELF && currentSort !== 'Relevance' && currentSort !== 'Last played';

  const [totalSongs, setTotalSongs] = useState<number>(0);
  const [sections, setSections] = useState<LibrarySection[]>([]);
  const [songMap, setSongMap] = useState<Map<number, SongSummary>>(new Map());

  // Where focus starts on mount, and where the View reports it to.
  const [initialFocus] = useState<FocusState>(() => ({
    index: sessionMemory.focusedIndex,
    col: sessionMemory.focusedCol,
    scrollOffset: sessionMemory.scrollOffset,
  }));
  const [focus, setFocus] = useState<FocusState>(initialFocus);
  const [focusRequest, setFocusRequest] = useState<LibraryViewData['focusRequest']>(null);
  const focusTokenRef = useRef(0);
  const [visibleIndices, setVisibleIndices] = useState<number[]>([]);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [isFastScrolling, setIsFastScrolling] = useState<boolean>(false);
  const [songDetail, setSongDetail] = useState<SongDetail | null>(null);
  const [songDifficultyOf, setSongDifficultyOf] = useState<{ id: string; value: number } | null>(null);
  const [previewNotes, setPreviewNotes] = useState<{ id: string; notes: LaneNote[] } | null>(null);

  const fetchingPagesRef = useRef<Set<number>>(new Set());
  const isRestoringOnMountRef = useRef<boolean>(true);

  const requestFocus = useCallback((index: number, scrollOffset: number) => {
    focusTokenRef.current += 1;
    setFocusRequest({ index, scrollOffset, token: focusTokenRef.current });
  }, []);

  // A refresh (a job appeared, failed or ended) keeps focus on this song id instead of starting at the top.
  const keepFocusIdRef = useRef<string | null>(null);
  const focusIndexRef = useRef(initialFocus.index);
  focusIndexRef.current = focus.index;

  // Reload library structure (shelves, sections, initial query)
  const reloadLibrary = useCallback(async () => {
    const shelfId = SHELF_TO_ID[activeShelf] || 'all';
    const sortId = SORT_TO_ID[currentSort] || 'relevance';
    const keepId = keepFocusIdRef.current;
    keepFocusIdRef.current = null;

    fetchingPagesRef.current.clear();
    // A refresh replaces the rows once the new ones are here, so the shelf doesn't blink empty.
    if (!keepId) setSongMap(new Map());

    try {
      let totalCount = 0;
      let initialSongs: SongSummary[] = [];

      if (isSectioned) {
        const secs = await getLibrarySections({ shelf: shelfId, sort: sortId, text: null }).catch(() => []);
        setSections(secs || []);
        totalCount = (secs || []).reduce((acc, s) => acc + s.count, 0);
        setTotalSongs(totalCount);

        // Fetch first page
        if (totalCount > 0) {
          const res = await queryLibrary({
            shelf: shelfId,
            sort: sortId,
            text: null,
            offset: 0,
            limit: PAGE_SIZE,
          });
          initialSongs = res.songs || [];
        }
      } else {
        setSections([]);
        const res = await queryLibrary({
          shelf: shelfId,
          sort: sortId,
          text: null,
          offset: 0,
          limit: PAGE_SIZE,
        });
        initialSongs = res.songs || [];
        totalCount = res.total;
        setTotalSongs(totalCount);
      }

      // Populate initial page into cache
      if (keepId) {
        setSongMap(new Map(initialSongs.map((s, idx) => [idx, s] as const)));
      } else if (initialSongs.length > 0) {
        setSongMap((prev) => {
          const next = new Map(prev);
          initialSongs.forEach((s, idx) => {
            next.set(idx, s);
          });
          return next;
        });
      }

      // Focus memory restoration
      const targetId =
        keepId || sessionMemory.lastSungSongId || (isRestoringOnMountRef.current ? sessionMemory.focusedSongId : null);
      sessionMemory.lastSungSongId = null;
      isRestoringOnMountRef.current = false;

      let restoredIdx = -1;
      if (targetId && totalCount > 0) {
        const foundPos = await getLibrarySongPosition({
          song_id: targetId,
          shelf: shelfId,
          sort: sortId,
        }).catch(() => null);
        if (foundPos !== null && foundPos !== undefined && foundPos >= 0 && foundPos < totalCount) {
          restoredIdx = foundPos;
        }
      }

      if (restoredIdx >= 0) {
        requestFocus(restoredIdx, sessionMemory.scrollOffset);
      } else if (keepId) {
        // The focused song left (cancelled, failed, removed): focus stays at its place, on the song now there.
        requestFocus(Math.max(0, Math.min(totalCount - 1, focusIndexRef.current)), 0);
      } else {
        requestFocus(0, 0);
      }
    } catch (e) {
      console.warn('Failed to query library:', e);
    }
  }, [activeShelf, currentSort, isSectioned, requestFocus]);

  // Keep the session memory current
  useEffect(() => {
    sessionMemory.activeShelf = activeShelf;
    sessionMemory.activeSort = currentSort;
    sessionMemory.focusedIndex = focus.index;
    sessionMemory.focusedCol = focus.col;
    sessionMemory.scrollOffset = focus.scrollOffset;
    sessionMemory.focusedSongId = songMap.get(focus.index)?.id || null;
  }, [activeShelf, currentSort, focus, songMap]);

  // Adjust sort when shelf switches to/from Recently played
  useEffect(() => {
    if (activeShelf === 'Recently played' && currentSort === 'Relevance') {
      const lpIdx = availableSorts.indexOf('Last played');
      if (lpIdx >= 0) setActiveSortIndex(lpIdx);
    } else if (activeShelf !== 'Recently played' && currentSort === 'Last played') {
      setActiveSortIndex(0);
    }
  }, [activeShelf, currentSort, availableSorts]);

  useEffect(() => {
    void reloadLibrary();
  }, [reloadLibrary]);

  // Songs on their way: refresh the shelf when a job appears, fails or ends, keeping focus on the same song. A song
  // that came in (song_added) takes the place of its pending row, so focus moves from the pending id to the new id.
  const songMapRef = useRef(songMap);
  songMapRef.current = songMap;
  const reloadRef = useRef(reloadLibrary);
  reloadRef.current = reloadLibrary;
  const renamedRef = useRef(new Map<string, string>());
  const [freshSongs, setFreshSongs] = useState<ReadonlySet<string>>(() => new Set());
  const refreshShelf = useCallback(() => {
    const id = songMapRef.current.get(focusIndexRef.current)?.id ?? null;
    keepFocusIdRef.current = id ? (renamedRef.current.get(id) ?? id) : null;
    void reloadRef.current();
    getLibraryShelves()
      .then((sh) => {
        const counts: Record<string, number> = {};
        for (const item of sh ?? []) counts[item.label] = item.count;
        setShelfCounts(counts);
      })
      .catch(() => {});
  }, []);
  const jobShape = jobs.map((j) => `${j.id}:${j.state === 'running' ? 'waiting' : j.state}`).join(',');
  const firstShape = useRef(true);
  useEffect(() => {
    if (firstShape.current) {
      firstShape.current = false;
      return;
    }
    refreshShelf();
  }, [jobShape, refreshShelf]);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    const timers: number[] = [];
    events.songAdded
      .listen((e) => {
        const { songId, pendingId } = e.payload;
        if (pendingId) renamedRef.current.set(pendingId, songId);
        setFreshSongs((prev) => new Set(prev).add(songId));
        timers.push(
          window.setTimeout(() => {
            setFreshSongs((prev) => {
              const next = new Set(prev);
              next.delete(songId);
              return next;
            });
          }, FRESH_MS)
        );
        refreshShelf();
      })
      .then((fn) => {
        if (gone) fn();
        else unlisten = fn;
      })
      .catch(console.warn);
    return () => {
      gone = true;
      unlisten?.();
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [refreshShelf]);

  // Load shelves list & counts
  useEffect(() => {
    getLibraryShelves()
      .then((sh) => {
        if (sh && sh.length > 0) {
          const counts: Record<string, number> = {};
          for (const item of sh) {
            counts[item.label] = item.count;
          }
          setShelfCounts(counts);
        }
      })
      .catch(() => {});
  }, []);

  // Poll periodically while totalSongs === 0 so a background scan on launch updates immediately
  useEffect(() => {
    if (totalSongs > 0) return;
    const interval = setInterval(() => {
      void reloadLibrary();
      getLibraryShelves()
        .then((sh) => {
          if (sh && sh.length > 0) {
            const counts: Record<string, number> = {};
            for (const item of sh) {
              counts[item.label] = item.count;
            }
            setShelfCounts(counts);
          }
        })
        .catch(() => {});
    }, 1000);
    return () => clearInterval(interval);
  }, [totalSongs, reloadLibrary]);

  // Listen to scan progress to reload on scan completion
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    events.libraryScanProgress
      .listen((e) => {
        if (e.payload) {
          setIsScanning(!e.payload.done);
          if (e.payload.done) {
            void reloadLibrary();
            getLibraryShelves()
              .then((sh) => {
                if (sh && sh.length > 0) {
                  const counts: Record<string, number> = {};
                  for (const item of sh) {
                    counts[item.label] = item.count;
                  }
                  setShelfCounts(counts);
                }
              })
              .catch(() => {});
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(console.warn);

    return () => {
      if (unlisten) unlisten();
    };
  }, [reloadLibrary]);

  // On-demand page fetching for the rows the View shows
  useEffect(() => {
    if (totalSongs === 0) return;

    const neededPages = new Set<number>();
    visibleIndices.forEach((idx) => {
      neededPages.add(Math.floor(idx / PAGE_SIZE));
    });

    // Prefetch previous & next pages
    Array.from(neededPages).forEach((p) => {
      if (p > 0) neededPages.add(p - 1);
      if ((p + 1) * PAGE_SIZE < totalSongs) neededPages.add(p + 1);
    });

    const shelfId = SHELF_TO_ID[activeShelf] || 'all';
    const sortId = SORT_TO_ID[currentSort] || 'relevance';

    neededPages.forEach((page) => {
      if (fetchingPagesRef.current.has(page)) return;

      const pageStart = page * PAGE_SIZE;
      const pageEnd = Math.min(totalSongs, pageStart + PAGE_SIZE);
      let hasMissing = false;
      for (let i = pageStart; i < pageEnd; i++) {
        if (!songMap.has(i)) {
          hasMissing = true;
          break;
        }
      }

      if (!hasMissing) return;

      fetchingPagesRef.current.add(page);
      queryLibrary({
        shelf: shelfId,
        sort: sortId,
        text: null,
        offset: pageStart,
        limit: PAGE_SIZE,
      })
        .then((res) => {
          fetchingPagesRef.current.delete(page);
          const loaded = res.songs || [];
          if (loaded.length > 0) {
            setSongMap((prev) => {
              const next = new Map(prev);
              loaded.forEach((song, i) => {
                next.set(pageStart + i, song);
              });
              return next;
            });
          }
        })
        .catch((err) => {
          fetchingPagesRef.current.delete(page);
          console.warn(`Failed to fetch page ${page}:`, err);
        });
    });
  }, [visibleIndices, totalSongs, activeShelf, currentSort, songMap]);

  // The song the card shows, as the View reports it: the focused search result, the grid's focused song, or none.
  // The preview, lane and difficulty all follow it.
  const [cardSong, setCardSong] = useState<SongSummary | null>(null);

  // Preview for the card's song. Its progress goes to the View through a source, not a prop.
  const previewTrack = useMemo(() => {
    if (!cardSong) return null;
    return {
      audioPath: cardSong.mp3,
      vocalsPath: cardSong.vocals,
      previewAudioPath: cardSong.preview_mp3,
      startMs: cardSong.preview_start_ms,
      durationMs: cardSong.duration_ms,
      brokenReason: cardSong.broken_reason,
    };
  }, [cardSong]);

  const {
    isPlaying: isPreviewPlaying,
    progress: previewProgressValue,
    positionMs: previewPositionValue,
  } = useAudioPreview(previewTrack, {
    // Library stays mounted under Get Ready on the song stage; its preview only plays while it is the screen.
    enabled: active !== false,
    debounceMs: 150,
    isScrolling: isFastScrolling,
  });

  const previewProgress = useMemo(() => createSource(0), []);
  useEffect(() => {
    previewProgress.set(previewProgressValue);
  }, [previewProgress, previewProgressValue]);
  // The card's preview lane runs on between these updates.
  const previewPosition = useMemo(() => createSource(0), []);
  useEffect(() => {
    previewPosition.set(previewPositionValue);
  }, [previewPosition, previewPositionValue]);

  // Fetch song details for card
  useEffect(() => {
    if (!cardSong) {
      setSongDetail(null);
      return;
    }
    let cancelled = false;
    getLibrarySong(cardSong.id)
      .then((det) => {
        if (!cancelled) setSongDetail(det);
      })
      .catch(() => {
        if (!cancelled) setSongDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [cardSong?.id]);

  // The card's difficulty is rated from the song's notes, which Rust does (encore_core::song_difficulty) for the card's song only.
  useEffect(() => {
    if (!cardSong) {
      setSongDifficultyOf(null);
      return;
    }
    let cancelled = false;
    const { id, path } = cardSong;
    void getSongDifficulty(path).then((value) => {
      if (!cancelled) setSongDifficultyOf({ id, value });
    });
    return () => {
      cancelled = true;
    };
  }, [cardSong?.id]);

  // The card's preview lane draws the card's song Part A notes. They load once focus rests, like the preview.
  useEffect(() => {
    if (!cardSong || cardSong.broken_reason || isFastScrolling) return;
    let cancelled = false;
    const { id, path } = cardSong;
    const timer = window.setTimeout(() => {
      loadSongDetails(path)
        .then((song) => {
          const notes: LaneNote[] = (song.parts[0]?.lines ?? []).flatMap((line) =>
            line.notes.map((n) => ({ start_ms: n.start_ms, end_ms: n.end_ms, pitch: n.pitch }))
          );
          if (!cancelled) setPreviewNotes({ id, notes });
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cardSong?.id, isFastScrolling]);

  // Favorite: writes it, then updates the counts and the loaded rows
  const toggleFavorite = useCallback(
    async (song: SongSummary) => {
      const targetId = song.id;
      // The card's heart shows the loaded detail when there is one, so toggle from what it shows.
      const shown = songDetail && songDetail.song.id === targetId ? songDetail.is_favorite : song.is_favorite;
      const nextVal = !shown;

      try {
        await apiSetFavorite(targetId, nextVal);
        setSongDetail((d) => (d && d.song.id === targetId ? { ...d, is_favorite: nextVal } : d));

        setShelfCounts((prev) => {
          const cur = prev['Favorites'] ?? 0;
          return { ...prev, Favorites: nextVal ? cur + 1 : Math.max(0, cur - 1) };
        });

        if (activeShelf === 'Favorites' && !nextVal) {
          void reloadLibrary();
        } else {
          setSongMap((prev) => {
            const next = new Map(prev);
            prev.forEach((val, k) => {
              if (val.id === targetId) {
                next.set(k, { ...val, is_favorite: nextVal });
              }
            });
            return next;
          });
        }
      } catch (e) {
        console.warn('Failed to set favorite:', e);
      }
    },
    [activeShelf, reloadLibrary, songDetail]
  );

  // Sing song (opens get-ready)
  const handleSingSong = useCallback(
    (song: SongSummary) => {
      if (song.broken_reason) {
        addToast('This song cannot be played: broken or missing files', { type: 'error' });
        return;
      }
      sessionMemory.lastSungSongId = song.id;
      sessionMemory.focusedSongId = song.id;
      sessionMemory.activeShelf = activeShelf;
      sessionMemory.activeSort = currentSort;
      sessionMemory.focusedIndex = focus.index;
      sessionMemory.focusedCol = focus.col;
      sessionMemory.scrollOffset = focus.scrollOffset;
      openGetReady(song.id, song);
    },
    [openGetReady, addToast, activeShelf, currentSort, focus]
  );

  // Random: the index of a song in the shelf other than the one in focus, or null when there are none
  const pickRandom = useCallback(
    async (currentSongId: string | null): Promise<number | null> => {
      if (totalSongs === 0) return null;
      const shelfId = SHELF_TO_ID[activeShelf] || 'all';
      const sortId = SORT_TO_ID[currentSort] || 'relevance';

      try {
        const randomId = await getLibraryRandomSong(shelfId, currentSongId);
        if (randomId) {
          const pos = await getLibrarySongPosition({ song_id: randomId, shelf: shelfId, sort: sortId });
          if (pos !== null && pos !== undefined && pos >= 0 && pos < totalSongs) {
            return pos;
          }
        }
      } catch {
        // Fallback local random pick
      }

      return Math.floor(Math.random() * totalSongs);
    },
    [totalSongs, activeShelf, currentSort]
  );

  // Search is part of the View (Encore): the query comes in, results go back, and a picked result opens Get Ready.
  const [searchResults, setSearchResults] = useState<SongSummary[]>([]);
  const searchSeq = useRef(0);

  // Search's sources part (doc-33 part 9): the songs your ready sources have that you don't, a page at a time. The
  // first page comes once the query rests 250 ms; a new query drops pages still on their way.
  const [sourcesReady, setSourcesReady] = useState(false);
  const sourcesReadyRef = useRef(false);
  const [sourceResults, setSourceResults] = useState<StoreSong[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesMore, setSourcesMore] = useState(false);
  const srcSeq = useRef(0);
  const srcQuery = useRef('');
  const srcCursor = useRef<string | null>(null);
  const srcMoreRef = useRef(false);
  const srcBusy = useRef(false);
  const srcTimer = useRef<number | null>(null);
  // Every source cover that has come in, by song key, so a row that comes after its cover still gets it.
  const sourceCovers = useRef(new Map<string, { cover: string; color: string }>());
  const withCovers = useCallback((songs: StoreSong[]): StoreSong[] => {
    let changed = false;
    const next = songs.map((s) => {
      const c = sourceCovers.current.get(s.key);
      if (!c || (s.cover === c.cover && s.color === c.color)) return s;
      changed = true;
      return { ...s, cover: c.cover, color: c.color };
    });
    return changed ? next : songs;
  }, []);
  const fetchSources = useCallback(
    async (seq: number, query: string, cursor: string | null) => {
      srcBusy.current = true;
      setSourcesLoading(true);
      try {
        let at = cursor;
        let page = await storeSearch(query, at, true);
        // A page can come back empty with more to come when every song on it is already yours: ask for the next.
        for (let i = 0; i < MAX_EMPTY_PAGES && !page.songs.length && page.more && page.nextCursor; i++) {
          if (seq !== srcSeq.current) return;
          at = page.nextCursor;
          page = await storeSearch(query, at, true);
        }
        if (seq !== srcSeq.current) return;
        const songs = withCovers(page.songs);
        setSourceResults((prev) => {
          if (!cursor) return songs;
          const seen = new Set(prev.map((x) => x.key));
          return [...prev, ...songs.filter((x) => !seen.has(x.key))];
        });
        srcCursor.current = page.nextCursor ?? null;
        srcMoreRef.current = page.more && !!page.nextCursor;
        setSourcesMore(srcMoreRef.current);
      } catch (e) {
        if (seq !== srcSeq.current) return;
        console.warn('store_search failed:', e);
        srcMoreRef.current = false;
        setSourcesMore(false);
      } finally {
        if (seq === srcSeq.current) {
          srcBusy.current = false;
          setSourcesLoading(false);
        }
      }
    },
    [withCovers]
  );
  const loadMoreSources = useCallback(() => {
    if (srcBusy.current || !srcMoreRef.current || !srcQuery.current) return;
    void fetchSources(srcSeq.current, srcQuery.current, srcCursor.current);
  }, [fetchSources]);
  useEffect(
    () => () => {
      if (srcTimer.current !== null) window.clearTimeout(srcTimer.current);
    },
    []
  );

  // The sources' part starts over for this query: pages still on their way are dropped, and the first page comes
  // once the query rests.
  const startSources = useCallback(
    (query: string) => {
      const sseq = ++srcSeq.current;
      if (srcTimer.current !== null) window.clearTimeout(srcTimer.current);
      srcTimer.current = null;
      srcQuery.current = query;
      srcCursor.current = null;
      srcMoreRef.current = false;
      srcBusy.current = false;
      setSourceResults([]);
      setSourcesMore(false);
      if (!query || !sourcesReadyRef.current) {
        setSourcesLoading(false);
        return;
      }
      // While the query rests, the placeholder rows already show.
      setSourcesLoading(true);
      srcBusy.current = true;
      srcTimer.current = window.setTimeout(() => {
        srcTimer.current = null;
        void fetchSources(sseq, query, null);
      }, SOURCE_DEBOUNCE_MS);
    },
    [fetchSources]
  );
  const handleSearch = useCallback(
    (query: string) => {
      const seq = ++searchSeq.current;
      startSources(query);
      if (!query) {
        setSearchResults([]);
        return;
      }
      queryLibrary({ shelf: 'all', sort: 'relevance', text: query, offset: 0, limit: 500 })
        .then((res) => seq === searchSeq.current && setSearchResults(res.songs || []))
        .catch(() => seq === searchSeq.current && setSearchResults([]));
    },
    [startSources]
  );
  // Which sources are ready. A source drops out while its process starts: on the app's start, and again whenever
  // it comes back from its idle stop, which the search itself triggers. A query asked meanwhile skipped it, so when
  // a source comes up while a query shows, the sources' part asks again. The listener goes first, and
  // the first answer counts only if no change came before it, so neither can leave a stale list behind.
  const readySourceIds = useRef(new Set<string>());
  useEffect(() => {
    let gone = false;
    let changed = false;
    let unlisten: (() => void) | undefined;
    const set = (ids: string[]) => {
      const added = ids.some((id) => !readySourceIds.current.has(id));
      readySourceIds.current = new Set(ids);
      sourcesReadyRef.current = ids.length > 0;
      setSourcesReady(ids.length > 0);
      if (added && srcQuery.current) startSources(srcQuery.current);
    };
    listenStoreSourcesChanged((e) => {
      changed = true;
      set(e.sources.map((s) => s.id));
    })
      .then((fn) => {
        if (gone) fn();
        else unlisten = fn;
      })
      .catch(() => {})
      .then(() => storeSources())
      .then((list) => !gone && !changed && set(list.map((s) => s.id)))
      .catch(() => {});
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [startSources]);
  // Source covers come after the search page, as the source fetches them: keep each one and put it on its row.
  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | undefined;
    listenStoreCovers((e) => {
      for (const c of e.covers) {
        sourceCovers.current.set(c.key, { cover: getMediaUrlSync(c.cover) ?? c.cover, color: c.color });
      }
      setSourceResults((prev) => withCovers(prev));
    })
      .then((fn) => {
        if (gone) fn();
        else unlisten = fn;
      })
      .catch(console.warn);
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [withCovers]);

  // The chorus preview of the focused source song, as Get Songs played it, while the Library is the screen.
  const [sourceCardSong, setSourceCardSong] = useState<ViewStoreSong | null>(null);
  const [sourcePreviewPlaying, setSourcePreviewPlaying] = useState(false);
  useEffect(() => {
    const song = active !== false ? sourceCardSong : null;
    setSourcePreviewPlaying(false);
    if (!song?.hasPreview) return;
    let gone = false;
    let started = false;
    const timer = window.setTimeout(() => {
      started = true;
      storePreviewPlay(song.sourceId, song.versions[0]?.resultId ?? song.key)
        .then(() => {
          if (gone) previewStop().catch(() => {});
          else setSourcePreviewPlaying(true);
        })
        .catch((e) => console.warn('Failed to play store preview:', e));
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      gone = true;
      window.clearTimeout(timer);
      if (started) previewStop().catch(() => {});
    };
  }, [sourceCardSong, active]);

  const getSource = useCallback((song: ViewStoreSong, resultId?: string) => {
    downloadsStart(song.sourceId, resultId ?? song.versions[0]?.resultId ?? song.key).catch(console.warn);
  }, []);
  // Quick picks while the search field is empty (the last songs sung), and the library's size.
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  const [librarySize, setLibrarySize] = useState<number | undefined>(undefined);
  useEffect(() => {
    queryLibrary({ shelf: 'recent', sort: 'last_played', text: null, offset: 0, limit: 3 })
      .then((res) => setRecentSearches((res.songs || []).map((x) => x.title)))
      .catch(() => {});
    queryLibrary({ shelf: 'all', sort: 'relevance', text: null, offset: 0, limit: 1 })
      .then((res) => setLibrarySize(res.total))
      .catch(() => {});
  }, [totalSongs]);

  const handleFocusChange = useCallback((index: number, col: number, scrollOffset: number) => {
    setFocus({ index, col, scrollOffset });
  }, []);

  return (
    <LibraryView
      reduceMotion={settings.reduce_motion}
      event={runningEvent ? { name: runningEvent.name, songs: runningEvent.rounds } : null}
      onOpenEvent={runningEvent ? () => openTab('events', { eventId: runningEvent.id }) : undefined}
      shelves={visibleShelves}
      activeShelf={activeShelf}
      sorts={availableSorts}
      sortIndex={activeSortIndex}
      currentSort={currentSort}
      totalSongs={totalSongs}
      sections={sections}
      songMap={songMap}
      isScanning={isScanning}
      songDetail={songDetail}
      songDifficulty={songDifficultyOf}
      previewPlaying={sourceCardSong ? sourcePreviewPlaying : isPreviewPlaying}
      previewProgress={previewProgress}
      previewPosition={previewPosition}
      previewNotes={previewNotes}
      initialFocus={initialFocus}
      focusRequest={focusRequest}
      onSelectShelf={setActiveShelf}
      onSortChange={(index) => setActiveSortIndex(index)}
      onFocusChange={handleFocusChange}
      onVisibleChange={setVisibleIndices}
      onFastScrollChange={setIsFastScrolling}
      onSing={handleSingSong}
      onSingId={(songId) => {
        sessionMemory.lastSungSongId = songId;
        sessionMemory.focusedSongId = songId;
        openGetReady(songId);
      }}
      onToggleFavorite={(song) => {
        void toggleFavorite(song);
      }}
      onRandom={pickRandom}
      onBack={() => openTab('main-menu')}
      jobs={jobs as unknown as ViewDownloadJob[]}
      freshSongs={freshSongs}
      onCancelJob={(id) => void downloadsCancel(id).catch(console.warn)}
      onRetryJob={(id) => void downloadsRetry(id).catch(console.warn)}
      onRemoveJob={(id) => void downloadsRemove(id).catch(console.warn)}
      searchResults={searchResults}
      recentSearches={recentSearches}
      librarySize={librarySize}
      onSearch={handleSearch}
      sourceResults={sourceResults as unknown as ViewStoreSong[]}
      sourcesLoading={sourcesLoading}
      sourcesMore={sourcesMore}
      sourcesReady={sourcesReady}
      onLoadMoreSources={loadMoreSources}
      onGetSource={getSource}
      onCardSongChange={setCardSong}
      onSourceCardChange={setSourceCardSong}
      frame={frame}
      active={active}
    />
  );
}
