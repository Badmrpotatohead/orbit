// QA fixture (#3949): ids defined via template-literal attribute assignments.
// dangling-handlers must treat `user-card` and `row-actions` as DEFINED ids
// even though they only appear inside JS template strings, so the
// getElementById / querySelector references below are NOT dangling.
// Expected: qa-dangling-handlers PASS (zero missing ids).
//
// Also guards the FAILURE CONDITION "must not flag non-id properties": the
// `idea` binding below must never be mistaken for an id definition or reference.
const idea = 1;

export function renderCard(item) {
  const container = document.createElement("div");
  container.innerHTML = `
    <div id="user-card">
      <span id="row-actions">${item.name}</span>
    </div>
  `;
  document.body.appendChild(container);

  // References to the template-literal ids above. These resolve because the
  // narrow id= matcher recorded them as definitions.
  document.getElementById("user-card").classList.add("active");
  document.querySelector("#row-actions").addEventListener("click", () => {
    return idea;
  });
}
