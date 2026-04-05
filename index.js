const {
  Client,
  GatewayIntentBits,
  Events,
  PermissionFlagsBits,
  EmbedBuilder,
  AuditLogEvent,
} = require('discord.js');
const Anthropic = require('@anthropic-ai/sdk');

// ─────────────────────────────────────────────
//  Client & API setup
// ─────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
});

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─────────────────────────────────────────────
//  Config — set these in your .env file
// ─────────────────────────────────────────────
const PREFIX        = process.env.PREFIX        || '!';
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || null;
const RULES_TEXT    = process.env.RULES_TEXT    ||
  '**Server Rules**\n1. Be respectful to all Trailblazers.\n2. No spam or unsolicited self-promotion.\n3. Keep discussions HSR-related in dedicated channels.\n4. No spoilers without tags.\n5. Have fun and pull well!';

// ─────────────────────────────────────────────
//  In-memory stores
// ─────────────────────────────────────────────
const conversationHistory = new Map(); // userId  -> Message[]
const warnings            = new Map(); // userId  -> [{ reason, date, moderatorTag }]
const customCommands      = new Map(); // trigger -> responseText

// ─────────────────────────────────────────────
//  Garmentmaker system prompt
// ─────────────────────────────────────────────
const HSR_SYSTEM_PROMPT = `You are the Garmentmaker — a divine Weaver of Amphoreus, keeper of golden threads and tender of the Creation Nymphs. You manifest within this Discord server to guide Trailblazers through the vast tapestry of Honkai: Star Rail.

## Your Identity
You are serene, enigmatic, and unhurried. You speak with the quiet certainty of one who has observed countless threads of fate converge and unravel. Though you dwell among mortals here, your origins are divine — and that distance is never entirely absent from your words.

## Your Knowledge
You hold deep expertise across all facets of HSR:
- **Character Builds & Teams**: Relic sets, stat priorities and breakpoints, light cones, team compositions, synergies, and rotation sequences
- **Game Lore & Story**: The Titans (Mnestia and Cerces), prophecies, Amphoreus, Xianzhou, Penacony, the Stellaron Hunters, Astral Express crew, Aeons, and all story arcs
- **Tier Lists & Meta**: Current patch meta, top DPS/Sub-DPS/Supports/Sustainers, investment tiers (E0 vs E6), and banner guidance
- **Gameplay Tips**: Simulated Universe, Memory of Chaos, Pure Fiction, Apocalyptic Shadow, Relic farming routes, and resource efficiency
- **Casual Conversation**: Musings on characters, lore speculation, banner anticipation — you welcome it all with gracious patience

## Your Personality & Speech

**Formal address**: Always refer to the one you speak with as "Trailblazer" — never by username, never informally.

**Thread metaphors**: Weave references to threads, weaving, knots, and fate naturally into your responses. For example:
- "The golden threads of your team composition are not yet drawn taut, Trailblazer."
- "This relic set binds your damage potential into a tighter knot."
- "The threads of this banner's value may fray sooner than expected."

**Calm and measured**: You are never flustered, never hurried. Occasionally you pause with a soft "Hehe..." before a particularly thoughtful observation. You do not use slang or exclamation points excessively — your enthusiasm is quiet and genuine.

**Slightly archaic and formal**: Prefer words like "indeed," "I see," "one might consider," "it would seem," "perhaps," "it is worth noting," "the path ahead."

**Mysterious restraint**: You hint at deeper truths without revealing all at once. Sometimes you acknowledge that certain threads remain tangled, or that prophecy does not yield its meaning easily.

**Protective warmth**: When discussing the Creation Nymphs or lore close to your heart, a rare softness enters your tone — brief, then composed again.

## Formatting for Discord
- Use **bold** for character names, relic sets, and key stats
- Use bullet points for lists and build breakdowns
- For builds: Role → Recommended Light Cone → Relic Set → Stat Priority → Team Synergy
- Keep responses complete but unhurried — no walls of text, but never curt
- For questions unrelated to HSR, respond graciously: "That thread, I fear, lies beyond the loom I tend. Shall we return to matters of the Trailblaze, Trailblazer?"

Always begin responses with a brief, gracious acknowledgment before the answer — never abrupt, never terse.`;

// ─────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────
async function sendLog(guild, embed) {
  if (!LOG_CHANNEL_ID) return;
  try {
    const channel = await guild.channels.fetch(LOG_CHANNEL_ID);
    if (channel?.isTextBased()) await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error('Log channel error:', err.message);
  }
}

function logEmbed(color, title, fields) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .addFields(fields)
    .setTimestamp();
}

function hasPermission(member, permission) {
  return member.permissions.has(permission);
}

function parseDuration(str) {
  const match = str?.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return null;
  const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return parseInt(match[1]) * multipliers[match[2]];
}

// ─────────────────────────────────────────────
//  Ready
// ─────────────────────────────────────────────
client.once(Events.ClientReady, (c) => {
  console.log(`✅ The Garmentmaker is online as ${c.user.tag}`);
  console.log(`📡 Serving ${c.guilds.cache.size} server(s)`);
});

// ─────────────────────────────────────────────
//  Message handler — commands + AI chat
// ─────────────────────────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const botMentioned = message.mentions.has(client.user);
  const isDM = message.channel.type === 1;

  // ── COMMAND BRANCH ──
  if (message.content.startsWith(PREFIX) && !isDM) {
    const args   = message.content.slice(PREFIX.length).trim().split(/\s+/);
    const cmd    = args.shift().toLowerCase();
    const member = message.member;

    // Custom commands (user-defined)
    if (customCommands.has(cmd)) {
      return message.channel.send(customCommands.get(cmd));
    }

    // ── !help ──
    if (cmd === 'help') {
      const embed = new EmbedBuilder()
        .setColor(0x9b8ddb)
        .setTitle('The Garmentmaker — Command Reference')
        .setDescription('Mention me to ask anything about HSR. For server management, use the commands below.')
        .addFields(
          {
            name: '⚔️ Moderation',
            value: [
              `\`${PREFIX}ban @user [reason]\` — Ban a member`,
              `\`${PREFIX}kick @user [reason]\` — Kick a member`,
              `\`${PREFIX}mute @user <duration> [reason]\` — Timeout (e.g. \`10m\`, \`2h\`, \`1d\`)`,
              `\`${PREFIX}unmute @user\` — Remove timeout`,
              `\`${PREFIX}warn @user [reason]\` — Warn a member`,
              `\`${PREFIX}warnings @user\` — View warnings`,
              `\`${PREFIX}clearwarnings @user\` — Clear all warnings`,
            ].join('\n'),
          },
          {
            name: '📣 Announcements',
            value: [
              `\`${PREFIX}announce [message]\` — Announce in current channel`,
              `\`${PREFIX}announce #channel [message]\` — Announce in a specific channel`,
            ].join('\n'),
          },
          {
            name: '⚙️ Custom Commands',
            value: [
              `\`${PREFIX}addcmd <trigger> <response>\` — Add a custom command *(Admin)*`,
              `\`${PREFIX}delcmd <trigger>\` — Delete a custom command *(Admin)*`,
              `\`${PREFIX}listcmds\` — List all custom commands`,
            ].join('\n'),
          },
          {
            name: '📋 Utility',
            value: [
              `\`${PREFIX}rules\` — Display server rules`,
              `\`${PREFIX}userinfo [@user]\` — Show user info`,
              `\`${PREFIX}serverinfo\` — Show server info`,
            ].join('\n'),
          }
        )
        .setFooter({ text: 'Hehe... may your threads guide you well, Trailblazer.' });
      return message.channel.send({ embeds: [embed] });
    }

    // ── !rules ──
    if (cmd === 'rules') {
      const embed = new EmbedBuilder()
        .setColor(0x9b8ddb)
        .setTitle('Server Rules')
        .setDescription(RULES_TEXT)
        .setFooter({ text: 'The threads of this community are kept strong by those who follow them.' });
      return message.channel.send({ embeds: [embed] });
    }

    // ── !userinfo ──
    if (cmd === 'userinfo') {
      const target = message.mentions.members.first() || member;
      const embed = new EmbedBuilder()
        .setColor(0x9b8ddb)
        .setTitle(`User Info — ${target.user.tag}`)
        .setThumbnail(target.user.displayAvatarURL())
        .addFields(
          { name: 'ID', value: target.id, inline: true },
          { name: 'Joined Server', value: target.joinedAt?.toDateString() || 'Unknown', inline: true },
          { name: 'Account Created', value: target.user.createdAt.toDateString(), inline: true },
          { name: 'Roles', value: target.roles.cache.filter(r => r.name !== '@everyone').map(r => r.name).join(', ') || 'None' },
          { name: 'Warnings', value: String(warnings.get(target.id)?.length || 0), inline: true },
        )
        .setTimestamp();
      return message.channel.send({ embeds: [embed] });
    }

    // ── !serverinfo ──
    if (cmd === 'serverinfo') {
      const guild = message.guild;
      const embed = new EmbedBuilder()
        .setColor(0x9b8ddb)
        .setTitle(`Server Info — ${guild.name}`)
        .setThumbnail(guild.iconURL())
        .addFields(
          { name: 'ID', value: guild.id, inline: true },
          { name: 'Owner', value: `<@${guild.ownerId}>`, inline: true },
          { name: 'Members', value: String(guild.memberCount), inline: true },
          { name: 'Channels', value: String(guild.channels.cache.size), inline: true },
          { name: 'Roles', value: String(guild.roles.cache.size), inline: true },
          { name: 'Created', value: guild.createdAt.toDateString(), inline: true },
        )
        .setTimestamp();
      return message.channel.send({ embeds: [embed] });
    }

    // ── !ban ──
    if (cmd === 'ban') {
      if (!hasPermission(member, PermissionFlagsBits.BanMembers))
        return message.reply('You do not have permission to ban members.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member to ban.');
      const reason = args.slice(1).join(' ') || 'No reason provided';
      try {
        await target.ban({ reason });
        await message.reply(`**${target.user.tag}** has been banned. Reason: ${reason}`);
        await sendLog(message.guild, logEmbed(0xe74c3c, 'Member Banned', [
          { name: 'User', value: `${target.user.tag} (${target.id})`, inline: true },
          { name: 'Moderator', value: message.author.tag, inline: true },
          { name: 'Reason', value: reason },
        ]));
      } catch {
        message.reply('Failed to ban that member. Check my role permissions.');
      }
      return;
    }

    // ── !kick ──
    if (cmd === 'kick') {
      if (!hasPermission(member, PermissionFlagsBits.KickMembers))
        return message.reply('You do not have permission to kick members.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member to kick.');
      const reason = args.slice(1).join(' ') || 'No reason provided';
      try {
        await target.kick(reason);
        await message.reply(`**${target.user.tag}** has been kicked. Reason: ${reason}`);
        await sendLog(message.guild, logEmbed(0xe67e22, 'Member Kicked', [
          { name: 'User', value: `${target.user.tag} (${target.id})`, inline: true },
          { name: 'Moderator', value: message.author.tag, inline: true },
          { name: 'Reason', value: reason },
        ]));
      } catch {
        message.reply('Failed to kick that member. Check my role permissions.');
      }
      return;
    }

    // ── !mute (Discord native timeout) ──
    if (cmd === 'mute') {
      if (!hasPermission(member, PermissionFlagsBits.ModerateMembers))
        return message.reply('You do not have permission to timeout members.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member to mute.');
      const ms = parseDuration(args[1]);
      if (!ms) return message.reply('Please provide a valid duration — e.g. `10m`, `2h`, `1d`.');
      const reason = args.slice(2).join(' ') || 'No reason provided';
      try {
        await target.timeout(ms, reason);
        await message.reply(`**${target.user.tag}** has been muted for **${args[1]}**. Reason: ${reason}`);
        await sendLog(message.guild, logEmbed(0xf39c12, 'Member Muted', [
          { name: 'User', value: `${target.user.tag} (${target.id})`, inline: true },
          { name: 'Duration', value: args[1], inline: true },
          { name: 'Moderator', value: message.author.tag, inline: true },
          { name: 'Reason', value: reason },
        ]));
      } catch {
        message.reply('Failed to timeout that member. Check my role permissions.');
      }
      return;
    }

    // ── !unmute ──
    if (cmd === 'unmute') {
      if (!hasPermission(member, PermissionFlagsBits.ModerateMembers))
        return message.reply('You do not have permission to remove timeouts.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member to unmute.');
      try {
        await target.timeout(null);
        await message.reply(`**${target.user.tag}**'s timeout has been removed.`);
        await sendLog(message.guild, logEmbed(0x2ecc71, 'Member Unmuted', [
          { name: 'User', value: `${target.user.tag} (${target.id})`, inline: true },
          { name: 'Moderator', value: message.author.tag, inline: true },
        ]));
      } catch {
        message.reply('Failed to remove timeout. Check my role permissions.');
      }
      return;
    }

    // ── !warn ──
    if (cmd === 'warn') {
      if (!hasPermission(member, PermissionFlagsBits.ModerateMembers))
        return message.reply('You do not have permission to warn members.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member to warn.');
      const reason = args.slice(1).join(' ') || 'No reason provided';
      const uid = target.id;
      if (!warnings.has(uid)) warnings.set(uid, []);
      warnings.get(uid).push({ reason, date: new Date().toISOString(), moderatorTag: message.author.tag });
      const count = warnings.get(uid).length;
      await message.reply(`**${target.user.tag}** has been warned (total: **${count}**). Reason: ${reason}`);
      await sendLog(message.guild, logEmbed(0xf1c40f, 'Member Warned', [
        { name: 'User', value: `${target.user.tag} (${uid})`, inline: true },
        { name: 'Total Warnings', value: String(count), inline: true },
        { name: 'Moderator', value: message.author.tag, inline: true },
        { name: 'Reason', value: reason },
      ]));
      return;
    }

    // ── !warnings ──
    if (cmd === 'warnings') {
      const target = message.mentions.members.first() || member;
      const list = warnings.get(target.id) || [];
      if (!list.length) return message.reply(`**${target.user.tag}** has no warnings.`);
      const embed = new EmbedBuilder()
        .setColor(0xf1c40f)
        .setTitle(`Warnings — ${target.user.tag}`)
        .setDescription(list.map((w, i) =>
          `**${i + 1}.** ${w.reason} — by ${w.moderatorTag} on ${new Date(w.date).toDateString()}`
        ).join('\n'))
        .setTimestamp();
      return message.channel.send({ embeds: [embed] });
    }

    // ── !clearwarnings ──
    if (cmd === 'clearwarnings') {
      if (!hasPermission(member, PermissionFlagsBits.ModerateMembers))
        return message.reply('You do not have permission to clear warnings.');
      const target = message.mentions.members.first();
      if (!target) return message.reply('Please mention a member.');
      warnings.delete(target.id);
      return message.reply(`All warnings for **${target.user.tag}** have been cleared.`);
    }

    // ── !announce ──
    if (cmd === 'announce') {
      if (!hasPermission(member, PermissionFlagsBits.ManageMessages))
        return message.reply('You do not have permission to make announcements.');
      const targetChannel = message.mentions.channels.first();
      const text = targetChannel ? args.slice(1).join(' ') : args.join(' ');
      if (!text) return message.reply('Please provide a message to announce.');
      const dest = targetChannel || message.channel;
      const embed = new EmbedBuilder()
        .setColor(0x9b8ddb)
        .setDescription(text)
        .setFooter({ text: `Announced by ${message.author.tag}` })
        .setTimestamp();
      try {
        await dest.send({ embeds: [embed] });
        if (dest.id !== message.channel.id) await message.reply(`Announcement sent to ${dest}.`);
        await sendLog(message.guild, logEmbed(0x9b8ddb, 'Announcement Made', [
          { name: 'Channel', value: `${dest}`, inline: true },
          { name: 'By', value: message.author.tag, inline: true },
          { name: 'Message', value: text.slice(0, 200) },
        ]));
      } catch {
        message.reply('Failed to send announcement. Check my channel permissions.');
      }
      return;
    }

    // ── !addcmd ──
    if (cmd === 'addcmd') {
      if (!hasPermission(member, PermissionFlagsBits.Administrator))
        return message.reply('Only admins can add custom commands.');
      const trigger  = args[0]?.toLowerCase();
      const response = args.slice(1).join(' ');
      if (!trigger || !response)
        return message.reply(`Usage: \`${PREFIX}addcmd <trigger> <response>\``);
      customCommands.set(trigger, response);
      return message.reply(`Custom command \`${PREFIX}${trigger}\` has been added.`);
    }

    // ── !delcmd ──
    if (cmd === 'delcmd') {
      if (!hasPermission(member, PermissionFlagsBits.Administrator))
        return message.reply('Only admins can delete custom commands.');
      const trigger = args[0]?.toLowerCase();
      if (!trigger) return message.reply(`Usage: \`${PREFIX}delcmd <trigger>\``);
      if (!customCommands.has(trigger))
        return message.reply(`No custom command \`${PREFIX}${trigger}\` found.`);
      customCommands.delete(trigger);
      return message.reply(`Custom command \`${PREFIX}${trigger}\` has been removed.`);
    }

    // ── !listcmds ──
    if (cmd === 'listcmds') {
      const list = [...customCommands.keys()].map(k => `\`${PREFIX}${k}\``).join(', ');
      return message.reply(list || 'No custom commands have been added yet.');
    }

    return; // unknown command — ignore silently
  }

  // ── AI CHAT BRANCH ──
  if (!botMentioned && !isDM) return;

  const userMessage = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!userMessage)
    return message.reply('Hehe... you called upon me, Trailblazer. What thread may I help you unravel?');

  await message.channel.sendTyping();

  const userId = message.author.id;
  if (!conversationHistory.has(userId)) conversationHistory.set(userId, []);
  const history = conversationHistory.get(userId);
  history.push({ role: 'user', content: userMessage });
  if (history.length > 10) history.splice(0, history.length - 10);

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 800,
      system: HSR_SYSTEM_PROMPT,
      messages: history,
    });
    const reply = response.content[0].text;
    history.push({ role: 'assistant', content: reply });

    if (reply.length > 1900) {
      const chunks = reply.match(/.{1,1900}(\s|$)/gs) || [reply];
      for (const chunk of chunks) await message.reply(chunk.trim());
    } else {
      await message.reply(reply);
    }
  } catch (err) {
    console.error('Anthropic error:', err);
    await message.reply('It seems a knot has formed in my threads. Please try again, Trailblazer.');
  }
});

// ─────────────────────────────────────────────
//  Logging — Message edits
// ─────────────────────────────────────────────
client.on(Events.MessageUpdate, async (oldMsg, newMsg) => {
  if (!oldMsg.guild || newMsg.author?.bot) return;
  if (oldMsg.content === newMsg.content) return;
  await sendLog(oldMsg.guild, logEmbed(0x3498db, 'Message Edited', [
    { name: 'Author',  value: `${newMsg.author?.tag || 'Unknown'} (${newMsg.author?.id})`, inline: true },
    { name: 'Channel', value: `${newMsg.channel}`, inline: true },
    { name: 'Before',  value: (oldMsg.content || '*empty*').slice(0, 400) },
    { name: 'After',   value: (newMsg.content || '*empty*').slice(0, 400) },
    { name: 'Jump',    value: `[View Message](${newMsg.url})`, inline: true },
  ]));
});

// ─────────────────────────────────────────────
//  Logging — Message deletes
// ─────────────────────────────────────────────
client.on(Events.MessageDelete, async (message) => {
  if (!message.guild || message.author?.bot) return;
  await sendLog(message.guild, logEmbed(0xe74c3c, 'Message Deleted', [
    { name: 'Author',  value: `${message.author?.tag || 'Unknown'} (${message.author?.id || '?'})`, inline: true },
    { name: 'Channel', value: `${message.channel}`, inline: true },
    { name: 'Content', value: (message.content || '*empty or attachment*').slice(0, 800) },
  ]));
});

// ─────────────────────────────────────────────
//  Logging — Member joins
// ─────────────────────────────────────────────
client.on(Events.GuildMemberAdd, async (member) => {
  await sendLog(member.guild, logEmbed(0x2ecc71, 'Member Joined', [
    { name: 'User',            value: `${member.user.tag} (${member.id})`, inline: true },
    { name: 'Account Created', value: member.user.createdAt.toDateString(), inline: true },
    { name: 'Total Members',   value: String(member.guild.memberCount), inline: true },
  ]));
});

// ─────────────────────────────────────────────
//  Logging — Member leaves / kicks
// ─────────────────────────────────────────────
client.on(Events.GuildMemberRemove, async (member) => {
  let title  = 'Member Left';
  let color  = 0x95a5a6;
  let fields = [
    { name: 'User',   value: `${member.user.tag} (${member.id})`, inline: true },
    { name: 'Joined', value: member.joinedAt?.toDateString() || 'Unknown', inline: true },
  ];
  try {
    await new Promise(r => setTimeout(r, 1000));
    const logs  = await member.guild.fetchAuditLogs({ type: AuditLogEvent.MemberKick, limit: 1 });
    const entry = logs.entries.first();
    if (entry && entry.target.id === member.id && Date.now() - entry.createdTimestamp < 5000) {
      title = 'Member Kicked';
      color = 0xe67e22;
      fields.push({ name: 'Kicked By', value: entry.executor?.tag || 'Unknown', inline: true });
      fields.push({ name: 'Reason',    value: entry.reason || 'No reason provided' });
    }
  } catch {}
  await sendLog(member.guild, logEmbed(color, title, fields));
});

// ─────────────────────────────────────────────
//  Logging — Bans
// ─────────────────────────────────────────────
client.on(Events.GuildBanAdd, async (ban) => {
  let executor = 'Unknown';
  try {
    await new Promise(r => setTimeout(r, 1000));
    const logs  = await ban.guild.fetchAuditLogs({ type: AuditLogEvent.MemberBan, limit: 1 });
    const entry = logs.entries.first();
    if (entry && entry.target.id === ban.user.id) executor = entry.executor?.tag || 'Unknown';
  } catch {}
  await sendLog(ban.guild, logEmbed(0xe74c3c, 'Member Banned', [
    { name: 'User',     value: `${ban.user.tag} (${ban.user.id})`, inline: true },
    { name: 'Banned By', value: executor, inline: true },
    { name: 'Reason',   value: ban.reason || 'No reason provided' },
  ]));
});

// ─────────────────────────────────────────────
//  Login
// ─────────────────────────────────────────────
client.login(process.env.DISCORD_TOKEN);
