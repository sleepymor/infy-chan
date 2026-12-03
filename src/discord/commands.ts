/**
 * Slash command definitions for registration.
 *
 * Single source of truth: `COMMANDS` is what gets pushed to Discord, and
 * `COMMAND_HELP` is what `/help` prints. They live in the same file so a new
 * command cannot be registered without appearing in help (the previous split
 * allowed exactly that drift).
 */

import { ChannelType, SlashCommandBuilder } from "discord.js";

const status = new SlashCommandBuilder()
  .setName("status")
  .setDescription("ITK service status, from Uptime Kuma")
  .addSubcommand((sub) =>
    sub.setName("all").setDescription("Overview of every published monitor"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("site")
      .setDescription("Status of one service, matched by name or URL fragment")
      .addStringOption((opt) =>
        opt.setName("name").setDescription("e.g. kuliah, gerbang, lms").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("history")
      .setDescription("Recent confirmed transitions for one monitor")
      .addStringOption((opt) => opt.setName("monitor").setDescription("Monitor name or id").setRequired(true))
      .addIntegerOption((opt) =>
        opt.setName("limit").setDescription("How many events (default 10)").setMinValue(1).setMaxValue(30),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName("refresh").setDescription("Force a fresh poll now (per-user cooldown applies)"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("brief")
      .setDescription("Plain-language snapshot of one service (local narration)")
      .addStringOption((opt) =>
        opt.setName("monitor").setDescription("Monitor name or URL fragment").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("discovery")
      .setDescription("[admin] Passive ITK hostname candidates awaiting review"),
  );

const security = new SlashCommandBuilder()
  .setName("security")
  .setDescription("Security radar — CVE and CISA KEV intelligence")
  .addSubcommand((sub) =>
    sub
      .setName("latest")
      .setDescription("Highest-relevance recent CVEs")
      .addIntegerOption((opt) =>
        opt.setName("limit").setDescription("Items to show (default 5)").setMinValue(1).setMaxValue(15),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("cve")
      .setDescription("One CVE in detail, from cache or NVD")
      .addStringOption((opt) =>
        opt.setName("id").setDescription("CVE id, e.g. CVE-2024-3094").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("kev")
      .setDescription("Recently added CISA Known Exploited Vulnerabilities")
      .addIntegerOption((opt) =>
        opt.setName("days").setDescription("Look-back window in days (default 14)").setMinValue(1).setMaxValue(90),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName("digest").setDescription("[admin] Publish the digest now, bypassing the schedule"),
  );

const repo = new SlashCommandBuilder()
  .setName("repo")
  .setDescription("GitHub repo of the week")
  .addSubcommand((sub) => sub.setName("weekly").setDescription("Show the current pick and runners-up"))
  .addSubcommand((sub) =>
    sub
      .setName("suggest")
      .setDescription("Suggest a repository for a future week")
      .addStringOption((opt) =>
        opt.setName("url").setDescription("https://github.com/owner/repo").setRequired(true),
      )
      .addStringOption((opt) => opt.setName("note").setDescription("Why is it worth reading?").setMaxLength(480)),
  )
  .addSubcommand((sub) =>
    sub.setName("review").setDescription("[admin] List pending suggestions"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("decide")
      .setDescription("[admin] Approve or reject a suggestion")
      .addIntegerOption((opt) => opt.setName("id").setDescription("Suggestion id from /repo review").setRequired(true))
      .addStringOption((opt) =>
        opt
          .setName("decision")
          .setDescription("approved | rejected")
          .setRequired(true)
          .addChoices(
            { name: "approved", value: "approved" },
            { name: "rejected", value: "rejected" },
          ),
      ),
  );

const quiz = new SlashCommandBuilder()
  .setName("quiz")
  .setDescription("Informatics trivia — one curated question, deterministic per day")
  .addStringOption((opt) =>
    opt
      .setName("answer")
      .setDescription("Your answer (A/B/C/D or the option text). Omit for a new question."),
  )
  .addBooleanOption((opt) => opt.setName("reset").setDescription("Clear your streak and start over"));

const convert = new SlashCommandBuilder()
  .setName("convert")
  .setDescription("Unit conversion (data, length, mass, time, temperature)")
  .addStringOption((opt) =>
    opt
      .setName("expression")
      .setDescription("e.g. 512mb to gb, 100km in mi, 98.6f to c")
      .setRequired(true),
  );

const gpa = new SlashCommandBuilder()
  .setName("gpa")
  .setDescription("Weighted GPA on the 4.0 scale")
  .addStringOption((opt) =>
    opt
      .setName("entries")
      .setDescription("grade:credits pairs, e.g. A:3 B+:4 C:2")
      .setRequired(true),
  );

const daily = new SlashCommandBuilder()
  .setName("daily")
  .setDescription("Today's engineering note")
  .addBooleanOption((opt) =>
    opt.setName("post").setDescription("[admin] Post to the alert channel instead of replying privately"),
  );

const voice = new SlashCommandBuilder()
  .setName("voice")
  .setDescription("Join a voice channel and speak with TTS")
  .addSubcommand((sub) =>
    sub
      .setName("join")
      .setDescription("[admin] Join a voice channel (defaults to yours)")
      .addChannelOption((opt) =>
        opt
          .setName("channel")
          .setDescription("Voice channel to join")
          .addChannelTypes(ChannelType.GuildVoice),
      ),
  )
  .addSubcommand((sub) => sub.setName("leave").setDescription("[admin] Leave the current voice channel"))
  .addSubcommand((sub) =>
    sub
      .setName("say")
      .setDescription("Speak text in the current voice channel")
      .addStringOption((opt) =>
        opt
          .setName("text")
          .setDescription("What should Infy-chan say?")
          .setRequired(true)
          .setMaxLength(500),
      ),
  )
  .addSubcommand((sub) => sub.setName("status").setDescription("Voice connection and TTS status"));

const rag = new SlashCommandBuilder()
  .setName("rag")
  .setDescription("Retrieval-augmented generation: crawl and index pages for mention answers")
  .addSubcommand((sub) =>
    sub
      .setName("add")
      .setDescription("[admin] Crawl a URL and index it for RAG answers")
      .addStringOption((opt) =>
        opt.setName("url").setDescription("Public URL to crawl and index").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("search")
      .setDescription("Search the indexed RAG pages for an answer")
      .addStringOption((opt) =>
        opt.setName("query").setDescription("What to search for").setRequired(true),
      ),
  )
  .addSubcommand((sub) => sub.setName("list").setDescription("List all indexed RAG documents"))
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("[admin] Remove an indexed RAG document by URL")
      .addStringOption((opt) =>
        opt.setName("url").setDescription("URL to remove from the index").setRequired(true),
      ),
  );

const bug = new SlashCommandBuilder()
  .setName("bug")
  .setDescription("Report something broken, or triage the queue")
  .addSubcommand((sub) =>
    sub
      .setName("report")
      .setDescription("Report a bug")
      .addStringOption((opt) =>
        opt.setName("body").setDescription("What happened, and what you expected instead").setRequired(true).setMaxLength(1500),
      )
      .addStringOption((opt) => opt.setName("command").setDescription("Slash command involved, if any").setMaxLength(60))
      .addStringOption((opt) =>
        opt
          .setName("severity")
          .setDescription("How bad is it?")
          .addChoices(
            { name: "trivial", value: "trivial" },
            { name: "normal", value: "normal" },
            { name: "major", value: "major" },
            { name: "critical", value: "critical" },
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("list")
      .setDescription("[admin] Oldest-highest-severity open reports")
      .addStringOption((opt) =>
        opt
          .setName("status")
          .setDescription("open (default) or all")
          .addChoices({ name: "open", value: "open" }, { name: "all", value: "all" }),
      )
      .addIntegerOption((opt) =>
        opt.setName("limit").setDescription("How many rows (default 10)").setMinValue(1).setMaxValue(25),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("close")
      .setDescription("[admin] Mark a report resolved or wontfix")
      .addIntegerOption((opt) => opt.setName("id").setDescription("Report id").setRequired(true))
      .addStringOption((opt) =>
        opt
          .setName("as")
          .setDescription("resolved (default) or wontfix")
          .addChoices({ name: "resolved", value: "resolved" }, { name: "wontfix", value: "wontfix" }),
      )
      .addStringOption((opt) => opt.setName("note").setDescription("Short resolution note").setMaxLength(400)),
  );

const settings = new SlashCommandBuilder()
  .setName("settings")
  .setDescription("[admin] Runtime channel routing, without a restart")
  .addSubcommand((sub) => sub.setName("show").setDescription("Show every channel target and where it resolves from"))
  .addSubcommand((sub) =>
    sub
      .setName("channel")
      .setDescription("Point a target at a channel")
      .addStringOption((opt) =>
        opt
          .setName("target")
          .setDescription("Which stream of posts")
          .setRequired(true)
          .addChoices(
            { name: "announcement", value: "announcement" },
            { name: "alerts", value: "alerts" },
            { name: "security", value: "security" },
            { name: "repo", value: "repo" },
            { name: "itk", value: "itk" },
          ),
      )
      .addChannelOption((opt) =>
        opt.setName("channel").setDescription("Destination text channel").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("reset")
      .setDescription("Drop the runtime override; the env default takes over")
      .addStringOption((opt) =>
        opt
          .setName("target")
          .setDescription("Which target to reset")
          .setRequired(true)
          .addChoices(
            { name: "announcement", value: "announcement" },
            { name: "alerts", value: "alerts" },
            { name: "security", value: "security" },
            { name: "repo", value: "repo" },
            { name: "itk", value: "itk" },
          ),
      ),
  );

const announce = new SlashCommandBuilder()
  .setName("announce")
  .setDescription("[admin] Post an announcement as the bot")
  .addStringOption((opt) =>
    opt.setName("message").setDescription("Announcement text (no @everyone from text)").setRequired(true).setMaxLength(1900),
  )
  .addStringOption((opt) =>
    opt
      .setName("target")
      .setDescription("Which channel target (default announcement)")
      .addChoices(
        { name: "announcement", value: "announcement" },
        { name: "alerts", value: "alerts" },
        { name: "security", value: "security" },
        { name: "repo", value: "repo" },
        { name: "itk", value: "itk" },
      ),
  )
  .addBooleanOption((opt) =>
    opt.setName("ping_role").setDescription("Also ping the configured outage role (never @everyone)"),
  );

const itkWatch = new SlashCommandBuilder()
  .setName("itk-watch")
  .setDescription("Live HTTP watch of the ITK estate")
  .addSubcommand((sub) =>
    sub
      .setName("show")
      .setDescription("Current probe results")
      .addStringOption((opt) => opt.setName("host").setDescription("Filter by hostname fragment")),
  )
  .addSubcommand((sub) =>
    sub
      .setName("history")
      .setDescription("Confirmed transitions for one host")
      .addStringOption((opt) => opt.setName("host").setDescription("Exact hostname").setRequired(true))
      .addIntegerOption((opt) => opt.setName("limit").setDescription("How many events (default 10)").setMinValue(1).setMaxValue(30)),
  )
  .addSubcommand((sub) =>
    sub
      .setName("add")
      .setDescription("[admin] Start probing an in-scope hostname")
      .addStringOption((opt) => opt.setName("host").setDescription("e.g. lms.itk.ac.id").setRequired(true)),
  )
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("[admin] Stop probing a hostname")
      .addStringOption((opt) => opt.setName("host").setDescription("Exact hostname").setRequired(true)),
  );

const about = new SlashCommandBuilder().setName("about").setDescription("Who I am, what I do, and what I deliberately do not do");
const help = new SlashCommandBuilder().setName("help").setDescription("Command list and a pointer to the docs");
const ping = new SlashCommandBuilder().setName("ping").setDescription("Liveness check — reports bot and upstream health");

export const COMMANDS = [
  status,
  security,
  repo,
  quiz,
  convert,
  gpa,
  daily,
  voice,
  bug,
  settings,
  announce,
  itkWatch,
  rag,
  about,
  help,
  ping,
].map((builder) => builder.toJSON());

export interface CommandHelpEntry {
  name: string;
  description: string;
  admin?: boolean;
}

/**
 * Human-facing help. `admin` entries are listed but flagged, so a non-admin can
 * see the capability exists without thinking it is broken when it refuses them.
 */
export const COMMAND_HELP: readonly CommandHelpEntry[] = [
  { name: "status all", description: "Overview of every published monitor" },
  { name: "status site", description: "One service, by name or URL fragment" },
  { name: "status history", description: "Confirmed transitions for one monitor" },
  { name: "status refresh", description: "Force a fresh poll (cooldown applies)" },
  { name: "status brief", description: "Plain-language snapshot of one service" },
  { name: "status discovery", description: "Passive ITK hostname candidates", admin: true },
  { name: "security latest", description: "Highest-relevance recent CVEs" },
  { name: "security cve", description: "One CVE in detail" },
  { name: "security kev", description: "Recently added known-exploited vulnerabilities" },
  { name: "security digest", description: "Publish the digest now", admin: true },
  { name: "repo weekly", description: "Current repo of the week" },
  { name: "repo suggest", description: "Suggest a repository" },
  { name: "repo review / decide", description: "Triage the suggestion queue", admin: true },
  { name: "quiz", description: "Deterministic daily trivia, with explanations" },
  { name: "convert", description: "Data / length / mass / time / temperature" },
  { name: "gpa", description: "Weighted GPA on the 4.0 scale" },
  { name: "daily", description: "Today's engineering note" },
  { name: "voice join", description: "Join a voice channel and speak with TTS", admin: true },
  { name: "voice leave", description: "Leave the current voice channel", admin: true },
  { name: "voice say", description: "Speak text in the current voice channel" },
  { name: "voice status", description: "Voice connection and TTS status" },
  { name: "bug report", description: "Report something broken (stored, not just posted)" },
  { name: "bug list", description: "Triage the open report queue", admin: true },
  { name: "bug close", description: "Resolve or wontfix a report", admin: true },
  { name: "settings show", description: "Where each stream of posts resolves", admin: true },
  { name: "settings channel", description: "Repoint a channel target without a restart", admin: true },
  { name: "settings reset", description: "Drop a channel override", admin: true },
  { name: "announce", description: "Post an announcement as the bot", admin: true },
  { name: "itk-watch show", description: "Live HTTP probe results for the ITK estate" },
  { name: "itk-watch history", description: "Confirmed transitions for one host" },
  { name: "itk-watch add / remove", description: "Manage the probed hostnames", admin: true },
  { name: "rag add", description: "Crawl and index a URL for RAG answers", admin: true },
  { name: "rag search", description: "Search indexed pages for an answer" },
  { name: "rag list", description: "List indexed RAG documents" },
  { name: "rag remove", description: "Remove an indexed RAG document", admin: true },
  { name: "ping", description: "Liveness + upstream health" },
  { name: "about", description: "Capabilities and deliberate limits" },
  { name: "help", description: "Show this command list" },
];

export const ADMIN_ONLY = new Set([
  "status discovery",
  "security digest",
  "repo review",
  "repo decide",
  "bug list",
  "bug close",
  "settings show",
  "settings channel",
  "settings reset",
  "announce",
  "voice join",
  "voice leave",
  "itk-watch add",
  "itk-watch remove",
  "rag add",
  "rag remove",
]);
