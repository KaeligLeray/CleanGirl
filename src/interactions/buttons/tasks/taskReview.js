import { EmbedBuilder } from 'discord.js';
import { TitanBotError, ErrorTypes } from '../../../utils/errorHandler.js';
import { reviewSubmission } from '../../../services/tasksService.js';

// customId format: task_review:<approve|reject>:<submissionId>
export default {
  name: 'task_review',

  async execute(interaction, client, args) {
    const [action, rawId] = args;
    const submissionId = Number.parseInt(rawId, 10);

    if (!['approve', 'reject'].includes(action) || !Number.isInteger(submissionId)) {
      throw new TitanBotError('Bad task_review customId', ErrorTypes.VALIDATION, 'This button is not valid.');
    }

    const approve = action === 'approve';
    const { submission, total } = await reviewSubmission(
      interaction.guildId,
      submissionId,
      interaction.user.id,
      approve,
    );

    const embed = new EmbedBuilder()
      .setColor(approve ? '#2ecc71' : '#e74c3c')
      .setTitle(approve ? 'Task approved' : 'Task rejected')
      .setDescription(
        approve
          ? `<@${submission.userId}> did **${submission.taskName}** and earned **${submission.points} pts**!\n\nTotal: **${total} pts**. Approved by <@${interaction.user.id}>.`
          : `<@${submission.userId}>'s proof for **${submission.taskName}** was rejected by <@${interaction.user.id}>. No points awarded.`,
      );

    // The photo is still attached to the message; point the embed back at it.
    if (submission.filename) {
      embed.setImage(`attachment://${submission.filename}`);
    }

    await interaction.update({
      embeds: [embed],
      components: [],
      allowedMentions: { parse: [] },
    });
  },
};
