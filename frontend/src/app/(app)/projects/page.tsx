"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useProjects, useProjectActions, type Project } from "@/hooks/useProjects";
import { ProjectForm } from "@/components/projects/ProjectForm";
import { Button, Card, EmptyState, PageHeader } from "@/components/ui";

export default function ProjectsPage() {
  const [status, setStatus] = useState<Project["status"]>("active");
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const { data, isLoading, error, mutate } = useProjects(status, offset);
  const { create } = useProjectActions();
  const router = useRouter();
  return <div className="space-y-5">
    <PageHeader title="Projects" description="Keep related conversations, meetings, and commitments together."
      actions={<Button onClick={() => setCreating(true)}>Create project</Button>} />
    <div className="flex gap-2" aria-label="Project status">
      {(["active", "archived"] as const).map((value) => <Button key={value} size="sm" aria-pressed={status === value}
        variant={status === value ? "secondary" : "ghost"} className="capitalize"
        onClick={() => { setStatus(value); setOffset(0); }}>{value}</Button>)}
    </div>
    {isLoading && <p role="status" className="text-fg-muted">Loading projects…</p>}
    {error && <p role="alert" className="text-red-400">Could not load projects. <button onClick={() => void mutate()} className="underline">Retry</button></p>}
    {!isLoading && !error && data?.projects.length === 0 && <Card className="p-0"><EmptyState title={status === "active" ? "Create your first project, then add sources to get started." : "No archived projects."} /></Card>}
    <div className="grid gap-3 sm:grid-cols-2">{data?.projects.map((project) => <Link key={project.id} href={`/projects/${project.id}`} className="rounded-container border border-line/60 bg-surface-raised p-4 transition-colors duration-state hover:border-line-strong">
      <h2 className="break-words font-semibold text-fg">{project.name}</h2>
      <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-fg-muted">{project.description || "No description yet."}</p>
      {project.target_date && <p className="mt-3 text-xs text-fg-muted">Target: {project.target_date}</p>}
    </Link>)}</div>
    <div className="flex justify-between text-sm text-fg-muted">
      <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(offset - 50)}>Previous</Button>
      <Button size="sm" variant="ghost" disabled={!data || data.projects.length < 50} onClick={() => setOffset(offset + 50)}>Next</Button>
    </div>
    {creating && <ProjectForm onClose={() => setCreating(false)} onSubmit={async (values) => {
      const project = await create(values); router.push(`/projects/${project.id}`);
    }} />}
  </div>;
}
