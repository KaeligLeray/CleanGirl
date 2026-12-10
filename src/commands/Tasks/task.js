import {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import {
  getTaskData,
  addTask,
  removeTask,
  createSubmission,
  attachSubmissionMessage,
  cancelSubmission,
} from '../../services/tasksService.js';

const MAX_PHOTO_BYTES = 9 * 1024 * 1024;

// Only formats Discord can show inside an embed.
const IMAGE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function parseTaskId(raw) {
  const id = Number.parseInt(String(raw).replace('#', ''), 10);
  if (!Number.isInteger(id) || id < 1) {
    throw new TitanBotError(
      'Invalid task id',
      ErrorTypes.VALIDATION,
      'Pick a task from the list that appears as you type.',
    );
  }
  return id;
}

export default {
  data: new SlashCommandBuilder()
    .setName('task')
    .setDescription('Chores and points: do a task, send a photo, earn points')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Create a new task')
        .addStringOption((o) =>
          o.setName('name').setDescription('What needs doing (e.g. Do the dishes)').setRequired(true).setMaxLength(60),
        )
        .addIntegerOption((o) =>
          o.setName('points').setDescription('Points earned for this task').setRequired(true).setMinValue(1).setMaxValue(1000),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Delete a task')
        .addStringOption((o) =>
          o.setName('task').setDescription('The task to delete').setRequired(true).setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) => sub.setName('list').setDescription('Show all tasks and their points'))
    .addSubcommand((sub) =>
      sub
        .setName('done')
        .setDescription('Submit a photo as proof that you did a task')
        .addStringOption((o) =>
          o.setName('task').setDescription('The task you did').setRequired(true).setAutocomplete(true),
        )
        .addAttachmentOption((o) =>
          o.setName('photo').setDescription('Photo of you doing the task').setRequired(true),
        ),
    )
    .addSubcommand((sub) => sub.setName('scoreboard').setDescription('Show who has the most points')),
  category: 'Tasks',

  async autocomplete(interaction) {
    const typed = interaction.options.getFocused().toLowerCase();
    const { tasks } = await getTaskData(interaction.guildId);

    const choices = tasks
      .filter((t) => t.name.toLowerCase().includes(typed))
      .slice(0, 25)
      .map((t) => ({ name: `${t.name} (${t.points} pts)`.slice(0, 100), value: String(t.id) }));

    await interaction.respond(choices);
  },

  async execute(interaction) {
    const deferred = await InteractionHelper.safeDefer(interaction);
    if (!deferred) return;

    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;

    if (sub === 'add') {
      const task = await addTask(guildId, {
        name: interaction.options.getString('name', true).trim(),
        points: interaction.options.getInteger('points', true),
        createdBy: interaction.user.id,
      });

      await InteractionHelper.safeEditReply(interaction, {
        embeds: [
          new EmbedBuilder()
            .setColor('#2ecc71')
            .setTitle('Task created')
            .setDescription(`**${task.name}** is worth **${task.points} pts**.`),
        ],
      });
      return;
    }

    if (sub === 'remove') {
      const removed = await removeTask(guildId, parseTaskId(interaction.options.getString('task', true)));

      await InteractionHelper.safeEditReply(interaction, {
        embeds: [new EmbedBuilder().setColor('#e67e22').setTitle('Task removed').setDescription(`**${removed.name}** was deleted.`)],
      });
      return;
    }

    if (sub === 'list') {
      const { tasks } = await getTaskData(guildId);

      const description = tasks.length
        ? tasks.map((t) => `**${t.name}** - ${t.points} pts`).join('\n')
        : 'No tasks yet. Create one with `/task add`.';

      await InteractionHelper.safeEditReply(interaction, {
        embeds: [new EmbedBuilder().setColor('#3498db').setTitle('Tasks').setDescription(description)],
      });
      return;
    }

    if (sub === 'scoreboard') {
      const { scores } = await getTaskData(guildId);
      const ranking = Object.entries(scores).sort((a, b) => b[1].points - a[1].points);

      const description = ranking.length
        ? ranking
            .map(([userId, s], i) => `**${i + 1}.** <@${userId}> - **${s.points} pts** (${s.completed} tasks done)`)
            .join('\n')
        : 'Nobody has any points yet. Do a task with `/task done`!';

      await InteractionHelper.safeEditReply(interaction, {
        embeds: [new EmbedBuilder().setColor('#f1c40f').setTitle('Scoreboard').setDescription(description)],
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (sub === 'done') {
      const taskId = parseTaskId(interaction.options.getString('task', true));
      const photo = interaction.options.getAttachment('photo', true);

      const extension = IMAGE_EXTENSIONS[photo.contentType?.split(';')[0]];
      if (!extension) {
        throw new TitanBotError(
          'Unsupported attachment type',
          ErrorTypes.VALIDATION,
          'Please attach a PNG, JPG, GIF or WEBP image.',
        );
      }
      if (photo.size > MAX_PHOTO_BYTES) {
        throw new TitanBotError(
          'Attachment too large',
          ErrorTypes.VALIDATION,
          'That photo is too large (max 9 MB). Try a smaller one.',
        );
      }

      const submission = await createSubmission(guildId, { taskId, userId: interaction.user.id });

      try {
        // Re-upload the photo so the proof stays viewable. Discord's own
        // attachment links from slash commands expire after a while.
        const response = await fetch(photo.url);
        if (!response.ok) throw new Error(`Photo download failed with status ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());

        const filename = `proof-${submission.id}.${extension}`;
        const file = new AttachmentBuilder(buffer, { name: filename });

        const embed = new EmbedBuilder()
          .setColor('#f1c40f')
          .setTitle('Task proof submitted')
          .setDescription(
            `${interaction.user} did **${submission.taskName}** (${submission.points} pts)\n\nWaiting for your partner to approve or reject.`,
          )
          .setImage(`attachment://${filename}`);

        const buttons = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`task_review:approve:${submission.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`task_review:reject:${submission.id}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
        );

        await interaction.editReply({ embeds: [embed], files: [file], components: [buttons] });

        const message = await interaction.fetchReply();
        await attachSubmissionMessage(guildId, submission.id, {
          messageId: message.id,
          channelId: message.channelId,
          filename,
        });
      } catch (error) {
        await cancelSubmission(guildId, submission.id).catch(() => {});
        throw error;
      }
    }
  },
};
