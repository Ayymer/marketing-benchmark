export const SWIPE_BOARD_ITEM_TYPES = ["ad", "capture", "campaign"] as const;

export type SwipeBoardItemType = (typeof SWIPE_BOARD_ITEM_TYPES)[number];

export interface SwipeBoardRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  itemCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface SwipeBoardItemRecord {
  id: string;
  boardId: string;
  projectId: string;
  brandId: string;
  brandName: string;
  brandDomain: string;
  itemType: SwipeBoardItemType;
  refId: string;
  title: string;
  notes: string;
  thumbnailUrl: string | null;
  sourceUrl: string | null;
  tags: string[];
  position: number;
  createdAt: string;
}

export interface SwipeBoardDetailRecord extends SwipeBoardRecord {
  items: SwipeBoardItemRecord[];
}

export interface CreateSwipeBoardInput {
  name: string;
  description?: string;
}

export interface UpdateSwipeBoardInput {
  name?: string;
  description?: string;
  expectedRevision?: number;
}

export interface AddSwipeBoardItemInput {
  brandId: string;
  itemType: SwipeBoardItemType;
  refId: string;
  title: string;
  notes?: string;
  thumbnailUrl?: string | null;
  sourceUrl?: string | null;
  tags?: string[];
  position?: number;
}

export interface UpdateSwipeBoardItemInput {
  title?: string;
  notes?: string;
  thumbnailUrl?: string | null;
  sourceUrl?: string | null;
  tags?: string[];
  position?: number;
}

export interface AddSwipeBoardItemResult {
  item: SwipeBoardItemRecord;
  deduplicated: boolean;
}
