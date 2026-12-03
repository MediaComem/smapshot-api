const Sequelize = require("sequelize");

const models = require("../../models");
const utils = require("../../utils/express");
const { inUniqueOrList, cleanProp } = require("../../utils/params");

const Op = Sequelize.Op;

exports.getList = utils.route(async (req, res) => {

  //function which transforms string value(s) in where clauses into LIKE statements
  function addLikeToValue(request_values) {

    const request_value_like=[]
    if (typeof(request_values) ==='string') {
      request_value_like.push(`%${request_values}%`);
    } else if (request_values instanceof Array){
        for (const req_value of request_values) {
          request_value_like.push(`%${req_value}%`);
        }
    } else {
      return undefined
    }
    return  { [Op.iLike]: { [Op.any]: request_value_like } }  // LIKE ANY ARRAY['cat', 'hat']

  }
  //where photographers
  const wherePhotographers = {
    id: inUniqueOrList(req.query.id),
    first_name: addLikeToValue(req.query.first_name),
    last_name: addLikeToValue(req.query.last_name),
    company: addLikeToValue(req.query.company),
    link: addLikeToValue(req.query.link)
  }
  const cleanedWherePhotographers = cleanProp(wherePhotographers);
 
  //REQUEST
  const results = await models.photographers.findAll({
    attributes: {
      include: [
        [models.sequelize.fn("COUNT", models.sequelize.col("images.id")), "nImages"]
      ]
    },
    include: [
      {
        model: models.images, 
        as: "images",
        attributes: [],
        required: false, //left join (so photographers with no images are also returned)
      }
    ],
    includeIgnoreAttributes: false,
    where: cleanedWherePhotographers,
    group: ["photographers.id"],
    
    order: [["id", "DESC"]]
  });

  res.status(200).send(results);
});



// POST /photographers/match
// ========================
//
// Finds the photographers matching full names, e.g. "Amel Bent" written in a CSV import file.
// A name is not split into first and last name (which part is which is unknown): it is compared,
// word by word and in any order, with the first and last name, the company, or both.
//  - exact: same words, ignoring case, order and commas ("Amel Bent", "Bent Amel", "Bent, Amel");
//  - suggestions: every word of the name is contained in the first name, last name or company.
// Accents are significant: "Helene" does not match "Hélène".

/** Maximum number of suggestions returned per name */
const MAX_SUGGESTIONS = 10;

const normalizeName = value => (value || '').toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
const wordsOf = value => normalizeName(value).split(' ').filter(Boolean);
const sameWords = (a, b) => a.length === b.length && [...a].sort().join(' ') === [...b].sort().join(' ');
/** Escapes the LIKE wildcards of a user value */
const escapeLike = value => value.replace(/[\\%_]/g, c => `\\${c}`);

function matchName(query, candidates) {
  const queryWords = wordsOf(query);
  const exact = [];
  const suggestions = [];
  if (!queryWords.length) return { query, exact, suggestions };

  for (const photographer of candidates) {
    const person = [...wordsOf(photographer.first_name), ...wordsOf(photographer.last_name)];
    const company = wordsOf(photographer.company);
    const forms = [person, company, [...person, ...company]].filter(form => form.length);

    if (forms.some(form => sameWords(form, queryWords))) {
      exact.push(photographer);
    } else {
      const fields = [photographer.first_name, photographer.last_name, photographer.company].map(normalizeName);
      if (queryWords.every(word => fields.some(field => field.includes(word)))) suggestions.push(photographer);
    }
  }
  return { query, exact, suggestions: suggestions.slice(0, MAX_SUGGESTIONS) };
}

exports.matchPhotographers = utils.route(async (req, res) => {
  const names = req.body.names;

  // Candidates: photographers with at least one word of the names in their first name, last name or company
  const words = [...new Set(names.flatMap(wordsOf))];
  let candidates = [];
  if (words.length) {
    const likes = words.map(word => `%${escapeLike(word)}%`);
    candidates = await models.photographers.findAll({
      attributes: ['id', 'first_name', 'last_name', 'link', 'company'],
      where: {
        [Op.or]: ['first_name', 'last_name', 'company'].map(field => ({
          [field]: { [Op.iLike]: { [Op.any]: likes } }
        }))
      },
      order: [['id', 'ASC']],
      raw: true
    });
  }

  res.status(200).send(names.map(name => matchName(name, candidates)));
});



// POST /photographers
// ==================

exports.postPhotographers = utils.route(async (req, res) => {

  const photographer = await models.photographers.create({
    first_name: req.body.first_name,
    last_name: req.body.last_name,
    link: req.body.link,
    company: req.body.company
  });
  res.status(201).send(photographer);
});