import React from 'react';

// Render the pilgrims block from index.html: an empty/loading/unavailable
// message plus one <li class="pilgrim"> per row showing name / gender
// (Male|Female) / age / id number, using the .pilgrim-* classes.
export default function PilgrimList({ pilgrims, emptyMessage }) {
  const hasRows = Array.isArray(pilgrims) && pilgrims.length > 0;
  return (
    <div className="pilgrims" id="pilgrims">
      <p className="pilgrims-empty" id="pilgrims-empty" hidden={hasRows}>
        {emptyMessage}
      </p>
      <ul className="pilgrim-list" id="pilgrim-list">
        {hasRows
          ? pilgrims.map((p, i) => (
              <li className="pilgrim" key={i}>
                <span className="pilgrim-name">{p.name || ''}</span>
                <span className="pilgrim-gender">
                  {p.gender === 'M'
                    ? 'Male'
                    : p.gender === 'F'
                      ? 'Female'
                      : p.gender || ''}
                </span>
                <span className="pilgrim-age">{p.age != null ? p.age : ''}</span>
                <span className="pilgrim-id">{p.id_proof_number || ''}</span>
              </li>
            ))
          : null}
      </ul>
    </div>
  );
}
