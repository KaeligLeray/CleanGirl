// tasksService.js
// Storage + rules for the chore/task points system.
// Everything for one server lives under a single key: guild:<guildId>:tasks

import { getFromDb, setInDb } from '../utils/database.js';
import { Mutex } from '../utils/mutex.js';
import { TitanBotError, ErrorTypes } from '../utils/errorHandler.js';

const MAX_TASKS = 50;
const MAX_REVIEWED_HISTORY = 100;

export const getTasksKey = (guildId) => `guild:${guildId}:tasks`;

function normalize(raw) {
  const data = raw && typeof raw === 'object' && raw.ok !== false ? raw : {};
  return {
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    nextTaskId: Number(data.nextTaskId) || 1,
    submissions: data.submissions && typeof data.submissions === 'object' ? data.submissions : {},
    nextSubmissionId: Number(data.nextSubmissionId) || 1,
    scores: data.scores && typeof data.scores === 'object' ? data.scores : {},
  };
}

function pruneHistory(data) {
  const reviewed = Object.values(data.submissions)
    .filter((s) => s.status !== 'pending')
    .sort((a, b) => a.id - b.id);

  const excess = reviewed.length - MAX_REVIEWED_HISTORY;
  for (let i = 0; i < excess; i += 1) {
    delete data.submissions[reviewed[i].id];
  }
}

// Load -> change -> save, one at a time per server so two button presses can't clash.
async function mutate(guildId, change) {
  const key = getTasksKey(guildId);
  return Mutex.runExclusive(key, async () => {
    const data = normalize(await getFromDb(key, null));
    const result = await change(data);
    pruneHistory(data);
    const saved = await setInDb(key, data);
    if (!saved) {
      throw new TitanBotError(
        'Failed to save task data',
        ErrorTypes.DATABASE,
        'Could not save that. Please try again in a moment.',
      );
    }
    return result;
  });
}

export async function getTaskData(guildId) {
  return normalize(await getFromDb(getTasksKey(guildId), null));
}

export async function addTask(guildId, { name, points, createdBy }) {
  return mutate(guildId, (data) => {
    if (data.tasks.length >= MAX_TASKS) {
      throw new TitanBotError(
        'Task limit reached',
        ErrorTypes.VALIDATION,
        `You can have at most ${MAX_TASKS} tasks. Remove one first.`,
      );
    }

    const duplicate = data.tasks.some((t) => t.name.toLowerCase() === name.toLowerCase());
    if (duplicate) {
      throw new TitanBotError(
        'Duplicate task name',
        ErrorTypes.VALIDATION,
        `A task called "${name}" already exists.`,
      );
    }

    const task = {
      id: data.nextTaskId,
      name,
      points,
      createdBy,
      createdAt: new Date().toISOString(),
    };
    data.nextTaskId += 1;
    data.tasks.push(task);
    return task;
  });
}

export async function removeTask(guildId, taskId) {
  return mutate(guildId, (data) => {
    const index = data.tasks.findIndex((t) => t.id === taskId);
    if (index === -1) {
      throw new TitanBotError('Task not found', ErrorTypes.VALIDATION, 'That task does not exist.');
    }
    const [removed] = data.tasks.splice(index, 1);
    return removed;
  });
}

// Reserves a submission slot. The proof message is posted afterwards.
export async function createSubmission(guildId, { taskId, userId }) {
  return mutate(guildId, (data) => {
    const task = data.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new TitanBotError('Task not found', ErrorTypes.VALIDATION, 'That task does not exist.');
    }

    const alreadyPending = Object.values(data.submissions).some(
      (s) => s.status === 'pending' && s.userId === userId && s.taskId === taskId,
    );
    if (alreadyPending) {
      throw new TitanBotError(
        'Duplicate pending submission',
        ErrorTypes.VALIDATION,
        `You already have a pending submission for "${task.name}". Wait for it to be reviewed.`,
      );
    }

    const submission = {
      id: data.nextSubmissionId,
      taskId: task.id,
      taskName: task.name,
      points: task.points,
      userId,
      status: 'pending',
      filename: null,
      messageId: null,
      channelId: null,
      createdAt: new Date().toISOString(),
    };
    data.nextSubmissionId += 1;
    data.submissions[submission.id] = submission;
    return submission;
  });
}

export async function attachSubmissionMessage(guildId, submissionId, { messageId, channelId, filename }) {
  return mutate(guildId, (data) => {
    const submission = data.submissions[submissionId];
    if (!submission) return null;
    submission.messageId = messageId;
    submission.channelId = channelId;
    submission.filename = filename;
    return submission;
  });
}

// Used when posting the proof message failed, so the slot doesn't stay "pending" forever.
export async function cancelSubmission(guildId, submissionId) {
  return mutate(guildId, (data) => {
    delete data.submissions[submissionId];
  });
}

// Approve or reject. Points are only awarded here, inside the lock,
// and only while the submission is still pending (double clicks are harmless).
export async function reviewSubmission(guildId, submissionId, reviewerId, approve) {
  return mutate(guildId, (data) => {
    const submission = data.submissions[submissionId];
    if (!submission) {
      throw new TitanBotError(
        'Submission not found',
        ErrorTypes.VALIDATION,
        'This submission no longer exists.',
      );
    }

    if (submission.status !== 'pending') {
      throw new TitanBotError(
        'Submission already reviewed',
        ErrorTypes.VALIDATION,
        'This submission has already been reviewed.',
      );
    }

    if (submission.userId === reviewerId) {
      throw new TitanBotError(
        'Self review blocked',
        ErrorTypes.PERMISSION,
        "You can't review your own submission. Ask your partner!",
      );
    }

    submission.status = approve ? 'approved' : 'rejected';
    submission.reviewedBy = reviewerId;
    submission.reviewedAt = new Date().toISOString();

    if (approve) {
      const score = data.scores[submission.userId] || { points: 0, completed: 0 };
      score.points += submission.points;
      score.completed += 1;
      data.scores[submission.userId] = score;
    }

    const total = data.scores[submission.userId]?.points ?? 0;
    return { submission: { ...submission }, total };
  });
}
