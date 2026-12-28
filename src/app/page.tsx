import { BenchmarkWorkspace } from "@/components/workspace/benchmark-workspace";
import {
  listFolders,
  listProjects,
  loadAvailablePresets,
} from "@/lib/projects/service";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const [folders, projects, presets] = await Promise.all([
    listFolders(),
    listProjects(),
    Promise.resolve(loadAvailablePresets()),
  ]);

  return (
    <BenchmarkWorkspace
      initialFolders={folders}
      initialProjects={projects}
      initialPresets={presets}
    />
  );
}
