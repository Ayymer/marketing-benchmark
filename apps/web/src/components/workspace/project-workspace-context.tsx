import type {
  BrandCategoryTabId,
  BrandInput,
  ProjectDetailResponse,
} from "@perca/core/shared";
import * as React from "react";

export type ProjectSubTabId =
  | "overview"
  | "price-chart"
  | "changes"
  | "campaigns"
  | "tarifs"
  | "flows"
  | "swipe-boards";

export interface ProjectWorkspaceContextValue {
  workspaceId: string | null;
  projectId: string;
  detail: ProjectDetailResponse | null;
  loadingDetail: boolean;
  selectedRunId: string | null;
  compareRunId: string | null;
  devMode: boolean;
  canWrite: boolean;
  isOwner: boolean;
  isRunning: boolean;
  onStartRefresh: () => Promise<void>;
  onOpenImportAds: (brandId?: string | null) => void;
  onOpenDossier: (brand: BrandInput, focusCapability?: string) => void;
  onOverridesSaved: () => Promise<void>;
  onNavigateBrand: (
    brandId: string,
    tab?: BrandCategoryTabId,
    search?: { highlightCampaign?: string; highlightOffer?: string },
  ) => void;
  onNavigateProjectTab: (tab: ProjectSubTabId) => void;
  fetch?: typeof globalThis.fetch;
}

const ProjectWorkspaceContext =
  React.createContext<ProjectWorkspaceContextValue | null>(null);

export function ProjectWorkspaceProvider({
  value,
  children,
}: {
  value: ProjectWorkspaceContextValue;
  children: React.ReactNode;
}) {
  return (
    <ProjectWorkspaceContext.Provider value={value}>
      {children}
    </ProjectWorkspaceContext.Provider>
  );
}

export function useProjectWorkspace(): ProjectWorkspaceContextValue {
  const ctx = React.useContext(ProjectWorkspaceContext);
  if (!ctx) {
    throw new Error(
      "useProjectWorkspace must be used inside a ProjectWorkspaceProvider.",
    );
  }
  return ctx;
}

export function useOptionalProjectWorkspace(): ProjectWorkspaceContextValue | null {
  return React.useContext(ProjectWorkspaceContext);
}
