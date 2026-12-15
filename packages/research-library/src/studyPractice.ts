export const studyRoles = ["course", "textbook", "paper", "notes", "practice", "other"] as const;
export type StudyRole = (typeof studyRoles)[number];
export const reviewGrades = ["again", "partial", "familiar", "mastered"] as const;
export type ReviewGrade = (typeof reviewGrades)[number];

export interface CourseInfo {
  planId: string;
  instructor: string;
  provider: string;
}
export interface StageInfo {
  moduleId: string;
  summary: string;
  enabled: boolean;
}
export interface StudyPrompt {
  id: string;
  moduleId: string;
  itemId: string | null;
  page: number | null;
  anchor: string | null;
  question: string;
  answer: string;
  resolved: boolean;
  practice: boolean;
  revision: number;
}
export interface PracticeCard extends StudyPrompt {
  dueAt: string | null;
  grade: ReviewGrade | null;
  reviewedAt: string | null;
  attempts: number;
}
export interface PracticeAttempt {
  id: string;
  cardId: string;
  revision: number;
  answer: string;
  grade: ReviewGrade;
}
export interface PracticeHistory extends PracticeAttempt {
  reviewedAt: string;
  dueAt: string;
  question: string;
}
export interface StageSource {
  itemId: string;
  page: number;
  anchor: string;
  quote: string;
  note: string;
  marked: boolean;
}
export interface StudyOverview {
  courses: CourseInfo[];
  stages: StageInfo[];
  roles: { itemId: string; role: StudyRole }[];
  cards: PracticeCard[];
  sources: StageSource[];
}

// Keep the cadence predictable and reproducible in offline desktop sessions.
// It is a self-assessment aid, independent of reading progress or collection.
export function nextReview(grade: ReviewGrade, consecutive: number, at: Date) {
  const streak = grade === "mastered" ? Math.min(5, consecutive + 1) : 0;
  const days =
    grade === "again"
      ? 1
      : grade === "partial"
        ? 2
        : grade === "familiar"
          ? 4
          : Math.min(90, 7 * 2 ** (streak - 1));
  return { streak, dueAt: new Date(at.getTime() + days * 86_400_000).toISOString() };
}

export interface StudyTarget {
  subjectId: string;
  subject: string;
  planId: string;
  plan: string;
  moduleId: string;
  module: string;
  goal: string;
  itemId: string | null;
}
